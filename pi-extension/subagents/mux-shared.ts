/**
 * Shared helpers for the multiplexer backends (tmux.ts, zellij.ts, herdr.ts).
 *
 * Kept in its own module so backends never import from mux.ts — mux.ts is the
 * dispatcher on top of the backends, and a back-import would create a cycle.
 */

import { execSync } from "node:child_process";

// ── Binary lookup ──

const commandAvailability = new Map<string, boolean>();

/** True when `command` exists on PATH (cached per process). */
export function hasCommand(command: string): boolean {
  if (commandAvailability.has(command)) {
    return commandAvailability.get(command)!;
  }

  let available = false;
  try {
    execSync(`command -v ${command}`, { stdio: "ignore" });
    available = true;
  } catch {
    available = false;
  }

  commandAvailability.set(command, available);
  return available;
}

// ── Shell helpers ──

/** Single-quote a string so it survives one round of shell parsing. */
export function shellEscape(s: string): string {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

// ── Misc ──

/** Last `lines` lines of a text blob (for screens read in full). */
export function tailLines(text: string, lines: number): string {
  const split = text.split("\n");
  if (split.length <= lines) return text;
  return split.slice(-lines).join("\n");
}

/** Synchronous sleep that works from sync code paths (Atomics.wait). */
export function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/** Read a positive-integer env knob, falling back to `fallback`. */
export function envPositiveInteger(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}
