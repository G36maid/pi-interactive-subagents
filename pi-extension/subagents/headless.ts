/**
 * Headless backend for the multiplexer surface layer (see mux.ts).
 *
 * Instead of a terminal multiplexer pane, a headless subagent is a detached
 * child process: the launcher writes the same launch script a pane would run
 * and spawns it with setsid, redirecting stdout/stderr to a log file. The
 * process therefore survives the parent pi, the terminal, and the multiplexer
 * — the whole point of the backend.
 *
 * Surfaces are self-describing ids of the form `headless://<log path>` so the
 * mux dispatcher can route the shared surface API (read/close/steer) without
 * extra per-subagent bookkeeping:
 *   read  → tail the log (sentinel lines land there, like a pane screen)
 *   close → kill the process group and clean the pid file
 *   steer → unsupported while running (a one-shot `pi -p` has no input);
 *           finished headless sessions resume as fresh detached runs.
 *
 * A `<sessionFile>.headless` lock records the live pid so a restarted parent
 * can tell "still running" (refuse resume) from "died with the old machine"
 * (safe to clear and resume).
 */
import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { tailLines } from "./mux-shared.ts";

// ── Surface ids ──

export const HEADLESS_SURFACE_PREFIX = "headless://";

export function isHeadlessSurface(surface: string): boolean {
  return surface.startsWith(HEADLESS_SURFACE_PREFIX);
}

/** The log file a surface id points at (already percent-decoded). */
export function headlessLogPath(surface: string): string {
  return decodeURIComponent(surface.slice(HEADLESS_SURFACE_PREFIX.length));
}

/**
 * Pre-allocate a headless surface for a subagent: reserve the log file name so
 * the surface id is stable before the process exists (the launcher embeds it
 * in the child's environment as PI_SUBAGENT_SURFACE). Idempotent per id.
 */
export function createHeadlessSurface(
  artifactDir: string,
  name: string,
  id: string,
): string {
  const safeName =
    name
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, "")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "") || "subagent";
  const logDir = join(artifactDir, "headless-logs");
  const log = join(logDir, `${safeName}-${id}.log`);
  rmSync(`${log}.pid`, { force: true });
  return HEADLESS_SURFACE_PREFIX + encodeURIComponent(log);
}

// ── Spawning ──

/**
 * Spawn the launch script as a detached process group writing to the
 * surface's log. Returns the child pid. The lock file records the pid so a
 * later resume (possibly from a restarted parent) can refuse while the run is
 * still live.
 */
export function spawnHeadlessScript(
  surface: string,
  scriptPath: string,
  sessionFile: string,
  name: string,
): number {
  const log = headlessLogPath(surface);
  mkdirSync(dirname(log), { recursive: true });

  const out = openSync(log, "a");
  let child;
  try {
    // detached: the child becomes its own process-group leader (setsid), so it
    // outlives this pi and can be killed as a group.
    child = spawn("bash", [scriptPath], {
      detached: true,
      stdio: ["ignore", out, out],
    });
  } finally {
    // Close our copy of the fd; the child holds its own.
    try { closeSync(out); } catch {}
  }
  const pid = child.pid ?? 0;
  if (!pid) {
    throw new Error(`Failed to spawn headless subagent script ${scriptPath}`);
  }
  child.unref();

  writeFileSync(`${log}.pid`, String(pid));
  writeHeadlessLock(sessionFile, { pid, name, log, startedAt: Date.now() });
  return pid;
}

// ── Reading (log tail = pane screen) ──

export function readHeadlessSurface(surface: string, lines = 50): string {
  const log = headlessLogPath(surface);
  try {
    return tailLines(readFileSync(log, "utf-8"), Math.max(1, lines));
  } catch {
    return "";
  }
}

export async function readHeadlessSurfaceAsync(
  surface: string,
  lines = 50,
): Promise<string> {
  return readHeadlessSurface(surface, lines);
}

// ── Closing ──

/**
 * Kill the headless run's process group (no-op if it already exited) and drop
 * the pid file. Best-effort: a completed run has nothing to kill.
 */
export function closeHeadlessSurface(surface: string): void {
  const log = headlessLogPath(surface);
  let pid = 0;
  try {
    pid = Number.parseInt(readFileSync(`${log}.pid`, "utf-8").trim(), 10);
  } catch {
    return;
  }
  if (Number.isInteger(pid) && pid > 1 && pidAlive(pid)) {
    try {
      // Negative pid signals the whole process group (bash + pi + its tools).
      process.kill(-pid, "SIGTERM");
    } catch {}
  }
  rmSync(`${log}.pid`, { force: true });
}

// ── Lock file (resume guard across parent restarts) ──

export interface HeadlessLock {
  pid: number;
  name: string;
  log: string;
  startedAt: number;
}

export function headlessLockPath(sessionFile: string): string {
  return `${sessionFile}.headless`;
}

function writeHeadlessLock(sessionFile: string, lock: HeadlessLock): void {
  try {
    writeFileSync(headlessLockPath(sessionFile), JSON.stringify(lock));
  } catch {}
}

export function readHeadlessLock(sessionFile: string): HeadlessLock | null {
  try {
    const raw = JSON.parse(readFileSync(headlessLockPath(sessionFile), "utf-8"));
    if (typeof raw?.pid === "number" && raw.pid > 1) return raw as HeadlessLock;
  } catch {}
  return null;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    // EPERM means the process exists but belongs to someone else — still alive.
    return error?.code === "EPERM";
  }
}

/**
 * Whether a headless run is still in flight for this session file. A stale
 * lock (process gone — e.g. the parent died before the watcher could clear
 * it) is cleared as a side effect, so callers can proceed to resume.
 * Returns "running", or null when nothing is in flight.
 */
export function headlessLockStatus(sessionFile: string): "running" | null {
  const lock = readHeadlessLock(sessionFile);
  if (!lock) return null;
  if (pidAlive(lock.pid)) return "running";
  // Stale: the watcher died with the old parent before it could clean up.
  rmSync(headlessLockPath(sessionFile), { force: true });
  if (lock.log) rmSync(`${lock.log}.pid`, { force: true });
  return null;
}

/** Drop the lock after a completed/aborted run (watcher cleanup). */
export function clearHeadlessLock(sessionFile: string): void {
  rmSync(headlessLockPath(sessionFile), { force: true });
}

// ── Hints ──

export function headlessSetupHint(): string {
  return (
    "Subagents can also run headless: detached processes that survive the terminal " +
    "(force with PI_SUBAGENT_MUX=headless). Running headless subagents cannot be steered; " +
    "finished ones resume by name."
  );
}

/** Thrown by mux.sendCommand when steering a running headless surface. */
export function headlessSteerError(): Error {
  return new Error(
    "This subagent runs headless (detached, no pane) and cannot be steered while running. " +
      "Its result still arrives on completion — or message it again after it finishes to resume it.",
  );
}
