/**
 * herdr backend for the multiplexer surface layer (see mux.ts).
 *
 * herdr (https://herdr.dev) is an agent-native terminal multiplexer: a
 * background server owns panes, and a CLI/socket API drives them. This backend
 * uses the plain pane primitives (split / run / read / rename / close) so the
 * extension's launch-script + sentinel flow works unchanged — the pane is an
 * ordinary terminal, not a herdr "agent" entry.
 *
 * Detection relies on `HERDR_PANE_ID`, which herdr exports to every process in
 * a pane (popup panes are the exception and don't get it — they can't spawn
 * siblings anyway). Pane ids are workspace-qualified (`w1:p2`) and stay valid
 * even if the pane is later moved (herdr keeps the old id as an alias).
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";

import { hasCommand } from "./mux-shared.ts";

const execFileAsync = promisify(execFile);

// ── Availability ──

/**
 * True when running inside a herdr pane with the herdr binary on PATH.
 */
export function isHerdrAvailable(): boolean {
  return !!process.env.HERDR_PANE_ID && hasCommand("herdr");
}

export function herdrSetupHint(): string {
  return "Start pi inside herdr (`herdr`, then run `pi`).";
}

function herdrPaneTarget(): string {
  const paneId = process.env.HERDR_PANE_ID;
  if (!paneId) {
    throw new Error(`HERDR_PANE_ID is not set. ${herdrSetupHint()}`);
  }
  return paneId;
}

// ── Output parsing ──

/**
 * Parse a `herdr pane split` response. Creation commands print JSON with the
 * new pane at `.result.pane.pane_id`; a regex fallback covers servers that
 * print extra text around the payload.
 */
export function parsePaneSplitOutput(output: string): string {
  try {
    const parsed = JSON.parse(output) as {
      result?: { pane?: { pane_id?: unknown } };
    };
    const paneId = parsed.result?.pane?.pane_id;
    if (typeof paneId === "string" && paneId.trim() !== "") {
      return paneId.trim();
    }
  } catch {
    // Fall through to the regex.
  }

  const match = output.match(/"pane_id"\s*:\s*"([^"]+)"/);
  if (match) return match[1];

  throw new Error(`Unexpected herdr pane split output: ${output.trim() || "(empty)"}`);
}

// ── Surface primitives ──

function herdrSync(args: string[]): string {
  return execFileSync("herdr", args, { encoding: "utf8" });
}

async function herdrAsync(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("herdr", args, { encoding: "utf8" });
  return stdout;
}

/**
 * Create a new pane for a subagent: a right split off the parent pi's pane
 * (the pane whose id HERDR_PANE_ID carries), labeled with the agent name.
 * Splitting leaves focus unchanged by default in herdr.
 */
export function createHerdrSurface(name: string): string {
  const surface = parsePaneSplitOutput(
    herdrSync(["pane", "split", herdrPaneTarget(), "--direction", "right", "--no-focus"]),
  );
  try {
    herdrSync(["pane", "rename", surface, name]);
  } catch {
    // Cosmetic — the pane label only aids humans scanning herdr's UI.
  }
  return surface;
}

/**
 * Create a new split in the given direction from an optional source pane.
 * herdr only splits right/down; left/up splits are created as right/down and
 * then swapped toward the requested neighbor (best-effort layout polish).
 */
export function createHerdrSurfaceSplit(
  name: string,
  direction: "left" | "right" | "up" | "down",
  fromSurface?: string,
): string {
  const from = fromSurface ?? herdrPaneTarget();
  const surface = parsePaneSplitOutput(
    herdrSync(["pane", "split", from, "--direction", "right", "--no-focus"]),
  );

  if (direction === "down" || direction === "up") {
    // Herdr has no down split from an arbitrary pane without knowing the
    // layout; approximate by swapping the new pane below its source.
    try {
      herdrSync(["pane", "swap", "--direction", "down", "--pane", surface]);
    } catch {
      // Optional layout polish.
    }
  } else if (direction === "left") {
    try {
      herdrSync(["pane", "swap", "--direction", "left", "--pane", surface]);
    } catch {
      // Optional layout polish.
    }
  }

  try {
    herdrSync(["pane", "rename", surface, name]);
  } catch {
    // Optional.
  }
  return surface;
}

/**
 * Send a command string to a pane and execute it. `pane run` is herdr's
 * purpose-built primitive: it honors the pane's live bracketed-paste mode and
 * submits text plus Enter atomically (safer than send-text + send-keys).
 */
export function sendHerdrCommand(surface: string, command: string): void {
  herdrSync(["pane", "run", surface, command]);
}

/**
 * Read the last `lines` rows of pane output (sync). `recent` reads the host
 * scrollback, matching the tmux capture-pane semantics the rest of the
 * extension expects.
 */
export function readHerdrScreen(surface: string, lines = 50): string {
  return herdrSync(["pane", "read", surface, "--source", "recent", "--lines", String(Math.max(1, lines))]);
}

/**
 * Read the last `lines` rows of pane output (async).
 */
export async function readHerdrScreenAsync(surface: string, lines = 50): Promise<string> {
  return herdrAsync(["pane", "read", surface, "--source", "recent", "--lines", String(Math.max(1, lines))]);
}

/**
 * Close a pane.
 */
export function closeHerdrSurface(surface: string): void {
  herdrSync(["pane", "close", surface]);
}

/**
 * The herdr backend, consumed by mux.ts.
 */
export const herdrBackend = {
  createSurface: createHerdrSurface,
  createSurfaceSplit: createHerdrSurfaceSplit,
  sendCommand: sendHerdrCommand,
  readScreen: readHerdrScreen,
  readScreenAsync: readHerdrScreenAsync,
  closeSurface: closeHerdrSurface,
};

// Exported for unit tests (no herdr binary needed).
export const __herdrTest__ = { parsePaneSplitOutput };
