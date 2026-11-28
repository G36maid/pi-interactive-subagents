/**
 * tmux backend for the multiplexer surface layer (see mux.ts).
 *
 * Everything the extension does to a pane goes through the small API in this
 * file: create/split a pane, type a command into it, read its screen, close
 * it. Keeping the tmux calls isolated means the dispatcher stays testable
 * without a multiplexer running.
 *
 * Panes are identified by tmux pane ids (e.g. `%12`). Splits always target
 * the parent pi's pane (`$TMUX_PANE`) so they follow the agent rather than
 * the user's focus.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

import { hasCommand } from "./mux-shared.ts";

import {
  defaultSubagentsConfigPath,
  readSubagentsConfig,
} from "./config.ts";

const execFileAsync = promisify(execFile);

// ── Availability ──

/**
 * True when running inside tmux with the tmux binary on PATH.
 * `TMUX` is set by tmux in every process it spawns (shell or pane).
 */
export function isTmuxAvailable(): boolean {
  return !!process.env.TMUX && hasCommand("tmux");
}

export function tmuxSetupHint(): string {
  return "Start pi inside tmux (`tmux new -A -s pi 'pi'`).";
}

function requireTmux(): void {
  if (!isTmuxAvailable()) {
    throw new Error(`tmux is required for subagents. ${tmuxSetupHint()}`);
  }
}

// ── Pane layout ──

/**
 * tmux layouts accepted by `tmux.layout` in subagents.json. Same names tmux's
 * own select-layout uses (Ctrl+b Alt+1..5):
 *   even-horizontal  equal columns
 *   even-vertical    equal rows
 *   main-horizontal  large pane on top, rest stacked below
 *   main-vertical    large pane on the left, rest in a column
 *   tiled            compact grid
 */
export const TMUX_LAYOUTS = [
  "even-horizontal",
  "even-vertical",
  "main-horizontal",
  "main-vertical",
  "tiled",
] as const;

export type TmuxLayout = (typeof TMUX_LAYOUTS)[number];

export const DEFAULT_TMUX_LAYOUT: TmuxLayout = "even-horizontal";

export interface TmuxConfig {
  layout: TmuxLayout;
}

/**
 * Currently active layout. Defaults to even-horizontal and is overridden at
 * extension load from the subagents config file (see loadTmuxConfig /
 * setSubagentTmuxLayout).
 */
let subagentTmuxLayout: TmuxLayout = DEFAULT_TMUX_LAYOUT;

export function setSubagentTmuxLayout(layout: TmuxLayout): void {
  subagentTmuxLayout = layout;
}

export function getSubagentTmuxLayout(): TmuxLayout {
  return subagentTmuxLayout;
}

function invalidTmuxConfig(source: string, message: string): never {
  throw new Error(`Invalid tmux config in ${source}: ${message}`);
}

function requireConfigObject(
  value: unknown,
  source: string,
  fieldName: string,
): Record<string, unknown> {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    invalidTmuxConfig(source, `${fieldName} must be an object`);
  }
  return value as Record<string, unknown>;
}

function rejectUnsupportedConfigKeys(
  value: Record<string, unknown>,
  allowedKeys: string[],
  source: string,
  fieldName: string,
): void {
  const unsupportedKeys = Object.keys(value).filter((key) => !allowedKeys.includes(key));
  if (unsupportedKeys.length > 0) {
    invalidTmuxConfig(source, `${fieldName} has unsupported key(s): ${unsupportedKeys.join(", ")}`);
  }
}

/**
 * Validate the `tmux` section of subagents.json. The whole section is optional
 * (missing section → default layout); when present, `layout` is required and
 * must be one of TMUX_LAYOUTS. Unknown keys are rejected so typos fail fast.
 */
export function parseTmuxConfig(rawConfig: unknown, source = "subagents.json"): TmuxConfig {
  const config = requireConfigObject(rawConfig, source, "root");
  if (config.tmux === undefined) {
    return { layout: DEFAULT_TMUX_LAYOUT };
  }
  const tmux = requireConfigObject(config.tmux, source, "tmux");
  rejectUnsupportedConfigKeys(tmux, ["layout"], source, "tmux");

  const rawLayout: unknown = tmux.layout;
  if (rawLayout === undefined) {
    invalidTmuxConfig(
      source,
      `tmux.layout is required when the tmux section is present. Valid layouts: ${TMUX_LAYOUTS.join(", ")}`,
    );
  }
  if (typeof rawLayout !== "string") {
    invalidTmuxConfig(source, `tmux.layout must be a string. Valid layouts: ${TMUX_LAYOUTS.join(", ")}`);
  }
  if (!TMUX_LAYOUTS.includes(rawLayout as TmuxLayout)) {
    invalidTmuxConfig(
      source,
      `tmux.layout "${rawLayout}" is not supported. Valid layouts: ${TMUX_LAYOUTS.join(", ")}`,
    );
  }
  return { layout: rawLayout as TmuxLayout };
}

/**
 * Read the tmux section from the pi-standard config file
 * (~/.pi/agent/extensions/subagents.json, see config.ts). A missing file or a
 * file without a tmux section yields the default layout — the section is
 * optional, so absence is not an error. Malformed JSON or an invalid tmux
 * section throws.
 */
export function loadTmuxConfig(configPath = defaultSubagentsConfigPath()): TmuxConfig {
  const rawConfig = readSubagentsConfig(configPath);
  if (!rawConfig) return { layout: DEFAULT_TMUX_LAYOUT };
  return parseTmuxConfig(rawConfig.parsed, rawConfig.sourcePath);
}

let rebalanceTimer: ReturnType<typeof setTimeout> | null = null;

function applyTmuxLayout(target: string): void {
  try {
    // -t <pane> resolves to that pane's window; does not change focus.
    execFileSync("tmux", ["select-layout", "-t", target, subagentTmuxLayout], {
      encoding: "utf8",
    });
  } catch {
    // Pane/window may be gone; balancing is best-effort.
  }
}

/**
 * Re-balance subagent panes so repeated splits don't leave them lopsided.
 * tmux halves the target pane on every split and dumps freed space onto a
 * neighbor on close, so without this panes drift to wildly uneven widths.
 * Applies the configured layout (subagentTmuxLayout) to the parent pi window.
 *
 * On spawn (`immediate: true`), applies the layout synchronously before
 * returning: parallel `subagent` tool calls run `createSurface()` back-to-back
 * in the same tick before awaiting shell startup, so a debounced layout would
 * never fire between splits and `$TMUX_PANE` would be halved until tmux fails
 * with `no space for a new pane`. On close (`immediate: false`), debounces
 * staggered exits into a single layout call. Non-fatal either way: a cosmetic
 * resize must never break spawning or watching.
 */
function rebalanceSurfaces(hintPane?: string, options?: { immediate?: boolean }): void {
  // Prefer the parent pi pane (stable; survives a closing subagent pane).
  const target = process.env.TMUX_PANE ?? hintPane;
  if (!target) return;
  if (rebalanceTimer) {
    clearTimeout(rebalanceTimer);
    rebalanceTimer = null;
  }
  if (options?.immediate) {
    applyTmuxLayout(target);
    return;
  }
  rebalanceTimer = setTimeout(() => {
    rebalanceTimer = null;
    applyTmuxLayout(target);
  }, 120);
}

// ── Surface primitives ──

/**
 * Create a new pane for a subagent: a right split off the parent pi's pane,
 * so new panes follow the agent rather than the user's focus.
 * See https://github.com/HazAT/pi-interactive-subagents/issues/12
 *
 * Returns the new pane id (e.g. `%12`).
 */
export function createTmuxSurface(name: string): string {
  void name; // tmux panes are not named; the pi process inside shows its own title.
  return createTmuxSurfaceSplit(name, "right", process.env.TMUX_PANE);
}

/**
 * Create a new split in the given direction from an optional source pane.
 * Returns the new pane id (e.g. `%12`).
 */
export function createTmuxSurfaceSplit(
  name: string,
  direction: "left" | "right" | "up" | "down",
  fromSurface?: string,
): string {
  void name;
  requireTmux();

  const args = ["split-window", "-d"];
  if (direction === "left" || direction === "right") {
    args.push("-h");
  } else {
    args.push("-v");
  }
  if (direction === "left" || direction === "up") {
    args.push("-b");
  }
  if (fromSurface) {
    args.push("-t", fromSurface);
  }
  args.push("-P", "-F", "#{pane_id}");

  const pane = execFileSync("tmux", args, { encoding: "utf8" }).trim();
  if (!pane.startsWith("%")) {
    throw new Error(`Unexpected tmux split-window output: ${pane}`);
  }

  rebalanceSurfaces(pane, { immediate: true });
  return pane;
}

/**
 * Send a command string to a pane and execute it.
 * Typed literally (`-l`) so special characters are not interpreted as keys,
 * then submitted with Enter.
 */
export function sendTmuxCommand(surface: string, command: string): void {
  requireTmux();
  execFileSync("tmux", ["send-keys", "-t", surface, "-l", command], { encoding: "utf8" });
  execFileSync("tmux", ["send-keys", "-t", surface, "Enter"], { encoding: "utf8" });
}

/**
 * Read the screen contents of a pane (sync).
 */
export function readTmuxScreen(surface: string, lines = 50): string {
  requireTmux();
  return execFileSync(
    "tmux",
    ["capture-pane", "-p", "-t", surface, "-S", `-${Math.max(1, lines)}`],
    {
      encoding: "utf8",
    },
  );
}

/**
 * Read the screen contents of a pane (async).
 */
export async function readTmuxScreenAsync(surface: string, lines = 50): Promise<string> {
  requireTmux();
  const { stdout } = await execFileAsync(
    "tmux",
    ["capture-pane", "-p", "-t", surface, "-S", `-${Math.max(1, lines)}`],
    { encoding: "utf8" },
  );
  return stdout;
}

/**
 * Close a pane.
 */
export function closeTmuxSurface(surface: string): void {
  requireTmux();
  execFileSync("tmux", ["kill-pane", "-t", surface], { encoding: "utf8" });
  rebalanceSurfaces();
}

/**
 * The tmux backend, consumed by mux.ts.
 */
export const tmuxBackend = {
  createSurface: createTmuxSurface,
  createSurfaceSplit: createTmuxSurfaceSplit,
  sendCommand: sendTmuxCommand,
  readScreen: readTmuxScreen,
  readScreenAsync: readTmuxScreenAsync,
  closeSurface: closeTmuxSurface,
};
