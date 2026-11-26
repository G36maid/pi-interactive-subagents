/**
 * Multiplexer surface layer — the only place the extension touches a terminal
 * multiplexer.
 *
 * Supported backends: tmux, zellij, herdr. The backend is detected once from
 * the environment (tmux → zellij → herdr; each proves itself with the env vars
 * its own panes carry) and can be forced with `PI_SUBAGENT_MUX=tmux|zellij|herdr`
 * — useful when multiplexers are nested, since env vars from an outer
 * multiplexer leak into inner panes.
 *
 * Everything the extension does to a pane goes through the small API here:
 * create/split a pane, type a command into it, read its screen, close it, and
 * poll for exit. Keeping the multiplexer calls isolated here means index.ts
 * stays testable without a multiplexer running.
 *
 * Panes are identified by backend-specific opaque ids (`%12` in tmux,
 * `pane:7` in zellij, `w1:p2` in herdr) — "surface" in this module.
 */
import { existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  isTmuxAvailable,
  tmuxSetupHint,
  tmuxBackend,
  loadTmuxConfig,
  setSubagentTmuxLayout,
} from "./tmux.ts";
import { isZellijAvailable, zellijSetupHint, zellijBackend } from "./zellij.ts";
import { isHerdrAvailable, herdrSetupHint, herdrBackend } from "./herdr.ts";
import {
  headlessSetupHint,
  headlessSteerError,
  isHeadlessSurface,
  readHeadlessSurface,
  readHeadlessSurfaceAsync,
  closeHeadlessSurface,
  spawnHeadlessScript,
} from "./headless.ts";
import { shellEscape } from "./mux-shared.ts";

// ── Backend detection ──

export type MuxBackendId = "tmux" | "zellij" | "herdr" | "headless";

export interface MuxSurfaceBackend {
  createSurface(name: string): string;
  createSurfaceSplit(
    name: string,
    direction: "left" | "right" | "up" | "down",
    fromSurface?: string,
  ): string;
  sendCommand(surface: string, command: string): void;
  readScreen(surface: string, lines?: number): string;
  readScreenAsync(surface: string, lines?: number): Promise<string>;
  closeSurface(surface: string): void;
}

const BACKENDS: Record<MuxBackendId, { available: () => boolean; hint: () => string; surface: MuxSurfaceBackend }> = {
  tmux: { available: isTmuxAvailable, hint: tmuxSetupHint, surface: tmuxBackend },
  zellij: { available: isZellijAvailable, hint: zellijSetupHint, surface: zellijBackend },
  herdr: { available: isHerdrAvailable, hint: herdrSetupHint, surface: herdrBackend },
};

function muxPreference(): MuxBackendId | null {
  const pref = (process.env.PI_SUBAGENT_MUX ?? "").trim().toLowerCase();
  if (pref === "tmux" || pref === "zellij" || pref === "herdr" || pref === "headless") return pref;
  return null;
}

/**
 * The active backend, or null when pi is not running inside a supported
 * multiplexer (or `PI_SUBAGENT_MUX` names one that isn't reachable).
 * Throws for an unknown `PI_SUBAGENT_MUX` value so typos fail loudly instead
 * of silently falling back to auto-detection.
 */
export function getMuxBackend(): MuxBackendId | null {
  const pref = muxPreference();
  if (pref) {
    // headless is always available (it is just a detached process); pane
    // backends must prove themselves.
    return pref === "headless" ? pref : BACKENDS[pref].available() ? pref : null;
  }

  if (process.env.PI_SUBAGENT_MUX) {
    const raw = process.env.PI_SUBAGENT_MUX.trim();
    throw new Error(
      `PI_SUBAGENT_MUX="${raw}" is not a supported multiplexer (tmux, zellij, herdr, headless).`,
    );
  }

  if (isTmuxAvailable()) return "tmux";
  if (isZellijAvailable()) return "zellij";
  if (isHerdrAvailable()) return "herdr";
  // No pane backend: fall back to detached-process subagents so spawning
  // works anywhere (pi -p, a bare shell, a service). Pane users never hit
  // this — their backend is detected above.
  return "headless";
}

export function isMuxAvailable(): boolean {
  try {
    return getMuxBackend() !== null;
  } catch {
    // An invalid PI_SUBAGENT_MUX means spawning cannot work — report
    // unavailable so tool paths show the setup hint instead of throwing.
    return false;
  }
}

/** Human name of the active backend ("tmux"/"zellij"/"herdr"), for messages. */
export function activeMuxName(): string {
  return getMuxBackend() ?? "multiplexer";
}

export function muxSetupHint(): string {
  const raw = process.env.PI_SUBAGENT_MUX?.trim();
  const prefix =
    raw && !muxPreference()
      ? `PI_SUBAGENT_MUX="${raw}" is not supported. `
      : "";
  const pref = muxPreference();
  if (pref === "headless") return prefix + headlessSetupHint();
  if (pref) return prefix + BACKENDS[pref].hint();
  return (
    prefix +
    "Start pi inside tmux (`tmux new -A -s pi 'pi'`), zellij (`zellij --session pi`, then run `pi`), or herdr (`herdr`, then run `pi`) — " +
    headlessSetupHint()
  );
}

function requireBackend(): MuxSurfaceBackend {
  const backend = getMuxBackend();
  if (!backend || backend === "headless") {
    throw new Error(`No terminal-multiplexer pane backend found. ${muxSetupHint()}`);
  }
  return BACKENDS[backend].surface;
}

/**
 * Apply the subagents.json multiplexer config (currently the tmux-only
 * `tmux.layout` section). Called once at extension load; a no-op for the
 * zellij and herdr backends, which manage pane placement themselves.
 */
export function configureMuxFromConfig(configPath?: string): void {
  setSubagentTmuxLayout(loadTmuxConfig(configPath).layout);
}

export { shellEscape };

// ── Surface primitives ──

/**
 * Create a new pane for a subagent. Placement is backend-specific (tmux: a
 * right split off the parent pi pane; zellij: the safest placement plan;
 * herdr: a right split of the parent pane). Returns a surface id.
 */
export function createSurface(name: string): string {
  if (getMuxBackend() === "headless") {
    // Headless surfaces are created by the launcher (createHeadlessSurface in
    // index.ts) — it owns the artifact dir the log file lives under.
    throw new Error("Headless subagents are launched by the subagent tool, not via createSurface.");
  }
  return requireBackend().createSurface(name);
}

/**
 * Create a new split in the given direction from an optional source pane.
 * Returns a surface id.
 */
export function createSurfaceSplit(
  name: string,
  direction: "left" | "right" | "up" | "down",
  fromSurface?: string,
): string {
  if (getMuxBackend() === "headless") {
    throw new Error("Headless subagents have no panes to split.");
  }
  return requireBackend().createSurfaceSplit(name, direction, fromSurface);
}

/**
 * Send a command string to a pane and execute it (types the text literally,
 * then submits with Enter).
 */
export function sendCommand(surface: string, command: string): void {
  if (isHeadlessSurface(surface)) {
    throw headlessSteerError();
  }
  requireBackend().sendCommand(surface, command);
}

/**
 * Send a long command to a pane by writing it to a script file first.
 * This avoids terminal line-wrapping issues that break commands exceeding the
 * pane's column width when sent character-by-character via sendCommand.
 *
 * By default the script is written to a temp directory, but callers can pass a
 * stable path (for example under session artifacts) so the exact invocation is
 * preserved for debugging.
 *
 * Returns the script path.
 */
export interface LaunchScriptOptions {
  scriptPath?: string;
  scriptPreamble?: string;
  /** Headless spawns: written at spawn time beside the session file. */
  headless?: { sessionFile: string; name: string };
}

/**
 * Write the launch script for a subagent command (shared by pane and headless
 * launches so both run byte-identical scripts). Returns the script path.
 */
export function writeLaunchScript(command: string, options?: LaunchScriptOptions): string {
  const scriptPath =
    options?.scriptPath ??
    join(
      tmpdir(),
      "pi-subagent-scripts",
      `cmd-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.sh`,
    );
  mkdirSync(dirname(scriptPath), { recursive: true });

  const scriptParts = ["#!/bin/bash"];
  if (options?.scriptPreamble) {
    scriptParts.push(options.scriptPreamble.trimEnd());
  }
  scriptParts.push(command);

  writeFileSync(scriptPath, scriptParts.join("\n") + "\n", {
    mode: 0o755,
  });
  return scriptPath;
}

/**
 * Run a launch script on a surface. Panes: write the script, type `bash <it>`
 * into the pane. Headless surfaces ("headless://…"): write the same script and
 * spawn it as a detached process group instead — there is no pane to type in.
 *
 * Returns the script path.
 */
export function sendLongCommand(
  surface: string,
  command: string,
  options?: LaunchScriptOptions,
): string {
  const scriptPath = writeLaunchScript(command, options);

  if (isHeadlessSurface(surface)) {
    if (!options?.headless) {
      throw new Error("Headless launches require options.headless (session file + name) for the resume lock.");
    }
    spawnHeadlessScript(surface, scriptPath, options.headless.sessionFile, options.headless.name);
    return scriptPath;
  }

  sendCommand(surface, `bash ${shellEscape(scriptPath)}`);
  return scriptPath;
}

/**
 * Read the last `lines` lines of a pane's screen (sync).
 */
export function readScreen(surface: string, lines = 50): string {
  if (isHeadlessSurface(surface)) return readHeadlessSurface(surface, lines);
  return requireBackend().readScreen(surface, lines);
}

/**
 * Read the last `lines` lines of a pane's screen (async).
 */
export async function readScreenAsync(surface: string, lines = 50): Promise<string> {
  if (isHeadlessSurface(surface)) return readHeadlessSurfaceAsync(surface, lines);
  return requireBackend().readScreenAsync(surface, lines);
}

/**
 * Close a pane.
 */
export function closeSurface(surface: string): void {
  if (isHeadlessSurface(surface)) {
    closeHeadlessSurface(surface);
    return;
  }
  requireBackend().closeSurface(surface);
}

// ── Exit polling ──

export interface PollResult {
  /** How the subagent exited */
  reason: "done" | "sentinel" | "error";
  /** Shell exit code (from sentinel). 0 for file-based exits. */
  exitCode: number;
  /** Error message if reason is "error" (auto-retry exhausted, provider overload, etc.) */
  errorMessage?: string;
}

/**
 * Interpret an `.exit` sidecar payload (written by the error path in
 * subagent-done.ts). Centralized so both the fast and slow paths in
 * pollForExit decode the payload the same way. Clean completions write no
 * sidecar and are detected via the terminal sentinel instead.
 *
 * Note: ask_question does NOT write a `.exit` sidecar — it keeps the session
 * open and signals the parent via a separate `.ask` file (see deliverPendingQuestion).
 */
function interpretExitSidecar(data: any): PollResult {
  if (data?.type === "error") {
    const errorMessage =
      typeof data.errorMessage === "string" && data.errorMessage.trim() !== ""
        ? data.errorMessage
        : "Subagent exited with stopReason=error (no errorMessage in sidecar).";
    return { reason: "error", exitCode: 1, errorMessage };
  }
  return { reason: "done", exitCode: 0 };
}

export const __pollForExitTest__ = { interpretExitSidecar };

/**
 * Poll until the subagent exits. Checks for a `.exit` sidecar file first
 * (written by the error path), falling back to the terminal sentinel for
 * clean-completion and crash detection.
 */
export async function pollForExit(
  surface: string,
  signal: AbortSignal,
  options: {
    interval: number;
    sessionFile?: string;
    sentinelFile?: string;
    onTick?: (elapsed: number) => void;
  },
): Promise<PollResult> {
  const start = Date.now();

  for (;;) {
    if (signal.aborted) {
      throw new Error("Aborted while waiting for subagent to finish");
    }

    // Fast path: check for .exit sidecar file (written by the error path)
    if (options.sessionFile) {
      try {
        const exitFile = `${options.sessionFile}.exit`;
        if (existsSync(exitFile)) {
          const data = JSON.parse(readFileSync(exitFile, "utf-8"));
          rmSync(exitFile, { force: true });
          return interpretExitSidecar(data);
        }
      } catch {}
    }

    // Check Claude sentinel file (written by plugin Stop hook)
    if (options.sentinelFile) {
      try {
        if (existsSync(options.sentinelFile)) {
          return { reason: "sentinel", exitCode: 0 };
        }
      } catch {}
    }

    // Slow path: read terminal screen for sentinel (crash detection)
    try {
      const screen = await readScreenAsync(surface, 5);
      const match = screen.match(/__SUBAGENT_DONE_(\d+)__/);
      if (match) {
        return { reason: "sentinel", exitCode: parseInt(match[1], 10) };
      }
    } catch {
      // Surface may have been destroyed — check if .exit file appeared in the meantime
      if (options.sessionFile) {
        try {
          const exitFile = `${options.sessionFile}.exit`;
          if (existsSync(exitFile)) {
            const data = JSON.parse(readFileSync(exitFile, "utf-8"));
            rmSync(exitFile, { force: true });
            return interpretExitSidecar(data);
          }
        } catch {}
      }
    }

    const elapsed = Math.floor((Date.now() - start) / 1000);
    options.onTick?.(elapsed);

    await new Promise<void>((resolve, reject) => {
      if (signal.aborted) return reject(new Error("Aborted"));
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, options.interval);
      function onAbort() {
        clearTimeout(timer);
        reject(new Error("Aborted"));
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }
}
