/**
 * zellij backend for the multiplexer surface layer (see mux.ts).
 *
 * Requires zellij ≥ 0.44, which added `--pane-id` targeting to the CLI actions
 * used here (`new-pane` returning the created pane id, `dump-screen`,
 * `close-pane`, `write`, `write-chars`). Earlier versions cannot address a
 * pane without focusing it, which breaks every non-interactive operation.
 *
 * Pane placement: zellij splits the *focused* pane by default and has no
 * runtime named layouts, so naively splitting would shrink the parent pane
 * with every spawn. Instead each spawn consults `list-panes --json` and picks
 * the safest placement: split the largest usable pane in the parent's tab when
 * the result stays comfortably sized, otherwise open a full-width stacked
 * pane, otherwise fall back to a plain right split next to the parent pane.
 * A filesystem lock serializes placement decisions across parallel spawns.
 *
 * Surfaces are `pane:<n>` strings; `<n>` matches the `$ZELLIJ_PANE_ID` the
 * pane's own processes see.
 */
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { hasCommand, tailLines, sleepSync, envPositiveInteger } from "./mux-shared.ts";

const execFileAsync = promisify(execFile);

// ── Availability ──

/**
 * True when running inside a zellij session with the zellij binary on PATH.
 * Older zellij builds expose `ZELLIJ`/`ZELLIJ_SESSION_NAME`; newer ones also
 * expose `ZELLIJ_PANE_ID` — any of them proves the session.
 */
export function isZellijAvailable(): boolean {
  return !!(process.env.ZELLIJ || process.env.ZELLIJ_SESSION_NAME) && hasCommand("zellij");
}

export function zellijSetupHint(): string {
  return "Start pi inside zellij (`zellij --session pi`, then run `pi`). zellij ≥ 0.44 is required.";
}

// ── Pane-scoped action plumbing ──

/**
 * Accepts `pane:7`, `terminal_7`, or `7` and returns the bare numeric id.
 */
function zellijPaneId(surface: string): string {
  return surface.startsWith("pane:") ? surface.slice("pane:".length) : surface;
}

/**
 * Pane-scoped zellij actions that must target a specific pane via --pane-id
 * (the ZELLIJ_PANE_ID env var is ignored by most of these).
 * See https://github.com/HazAT/pi-interactive-subagents/issues/19
 */
const ZELLIJ_PANE_SCOPED_ACTIONS = new Set([
  "close-pane",
  "dump-screen",
  "rename-pane",
  "move-pane",
  "write",
  "write-chars",
  "send-keys",
]);

function zellijActionArgs(args: string[], surface?: string): string[] {
  if (!surface) return ["action", ...args];
  const action = args[0];
  if (!ZELLIJ_PANE_SCOPED_ACTIONS.has(action)) return ["action", ...args];
  // Don't double-add if caller already specified it.
  if (args.includes("--pane-id") || args.includes("-p")) return ["action", ...args];
  return ["action", action, "--pane-id", zellijPaneId(surface), ...args.slice(1)];
}

function zellijEnv(surface?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (surface) {
    env.ZELLIJ_PANE_ID = zellijPaneId(surface);
  }
  return env;
}

function zellijActionSync(args: string[], surface?: string): string {
  return execFileSync("zellij", zellijActionArgs(args, surface), {
    encoding: "utf8",
    env: zellijEnv(surface),
  });
}

async function zellijActionAsync(args: string[], surface?: string): Promise<string> {
  const { stdout } = await execFileAsync("zellij", zellijActionArgs(args, surface), {
    encoding: "utf8",
    env: zellijEnv(surface),
  });
  return stdout;
}

/**
 * Parse the pane id `new-pane` prints (e.g. "terminal_7") into a surface id.
 */
function parseZellijPaneSurface(rawId: string, context: string): string {
  const idMatch = rawId.match(/(\d+)/);
  if (!idMatch) {
    throw new Error(`Unexpected zellij pane id from ${context}: ${rawId || "(empty)"}`);
  }
  return `pane:${idMatch[1]}`;
}

// ── Placement planning ──

// Mirrors Zellij 0.44.x tab minimums, used to predict which pane Zellij itself
// will choose for a directionless split.
const ZELLIJ_MIN_TERMINAL_WIDTH = 5;
const ZELLIJ_MIN_TERMINAL_HEIGHT = 5;
const ZELLIJ_CURSOR_HEIGHT_WIDTH_RATIO = 4;

// Pi subagents need more usable space than Zellij's internal minimum. These can
// be tuned per session without another code change.
const DEFAULT_ZELLIJ_SUBAGENT_MIN_COLUMNS = 50;
const DEFAULT_ZELLIJ_SUBAGENT_MIN_ROWS = 10;

export interface ZellijPaneSnapshot {
  id: number;
  is_plugin?: boolean;
  is_floating?: boolean;
  is_selectable?: boolean;
  exited?: boolean;
  pane_rows?: number;
  pane_columns?: number;
  tab_id?: number;
  is_focused?: boolean;
}

export type ZellijSplitDirection = "down" | "right";

export type ZellijPlacementPlan =
  | {
      mode: "split";
      anchorPaneId: number;
      targetPaneId: number;
      tabId: number;
      splitDirection: ZellijSplitDirection;
    }
  | { mode: "stack"; anchorPaneId: number; targetPaneId: number; tabId: number };

function paneArea(pane: ZellijPaneSnapshot): number {
  return (pane.pane_rows ?? 0) * (pane.pane_columns ?? 0);
}

function isUsableZellijTiledPane(pane: ZellijPaneSnapshot): boolean {
  return (
    !pane.is_plugin &&
    !pane.is_floating &&
    pane.is_selectable !== false &&
    !pane.exited &&
    typeof pane.pane_rows === "number" &&
    typeof pane.pane_columns === "number"
  );
}

/**
 * Predict which direction zellij itself would pick when opening a pane in the
 * given pane's space: tall panes split down, wide panes split right.
 */
export function predictZellijSplitDirection(pane: ZellijPaneSnapshot): ZellijSplitDirection | null {
  const columns = pane.pane_columns ?? 0;
  const rows = pane.pane_rows ?? 0;
  if (columns < ZELLIJ_MIN_TERMINAL_WIDTH || rows < ZELLIJ_MIN_TERMINAL_HEIGHT) return null;

  if (rows * ZELLIJ_CURSOR_HEIGHT_WIDTH_RATIO > columns && rows > ZELLIJ_MIN_TERMINAL_HEIGHT * 2) {
    return "down";
  }

  if (columns > ZELLIJ_MIN_TERMINAL_WIDTH * 2) {
    return "right";
  }

  return null;
}

/**
 * Can a subagent comfortably live in half of this pane? Checks zellij's own
 * split minimums against the predicted direction, then the configured
 * subagent minimums against the resulting half.
 */
export function canSplitZellijPane(
  pane: ZellijPaneSnapshot,
  minColumns = ZELLIJ_MIN_TERMINAL_WIDTH,
  minRows = ZELLIJ_MIN_TERMINAL_HEIGHT,
): boolean {
  const columns = pane.pane_columns ?? 0;
  const rows = pane.pane_rows ?? 0;
  const direction = predictZellijSplitDirection(pane);
  if (!direction) return false;

  if (direction === "down") {
    return columns >= minColumns && Math.floor(rows / 2) >= minRows;
  }

  return rows >= minRows && Math.floor(columns / 2) >= minColumns;
}

function zellijTabPanesForParent(
  panes: ZellijPaneSnapshot[],
  parentPaneId: number,
): { parentPane: ZellijPaneSnapshot; tabPanes: ZellijPaneSnapshot[] } | null {
  const parentPane = panes.find((pane) => !pane.is_plugin && pane.id === parentPaneId);
  if (!parentPane || typeof parentPane.tab_id !== "number") return null;

  const tabPanes = panes.filter((pane) => pane.tab_id === parentPane.tab_id).filter(isUsableZellijTiledPane);

  return { parentPane, tabPanes };
}

/**
 * Stacked fallback: open the subagent as a full-width stacked pane on the
 * largest other pane in the parent's tab.
 */
export function selectZellijStackPlacement(
  panes: ZellijPaneSnapshot[],
  parentPaneId: number,
): ZellijPlacementPlan | null {
  const tabInfo = zellijTabPanesForParent(panes, parentPaneId);
  if (!tabInfo) return null;

  const stackTarget = tabInfo.tabPanes.filter((pane) => pane.id !== parentPaneId).sort((a, b) => paneArea(b) - paneArea(a))[0];
  if (!stackTarget) return null;

  return {
    mode: "stack",
    anchorPaneId: stackTarget.id,
    targetPaneId: stackTarget.id,
    tabId: tabInfo.parentPane.tab_id!,
  };
}

/**
 * Pick a placement for a new subagent pane: a tiled split when every pane
 * zellij might split would remain usable for the split direction it would
 * choose, otherwise a stacked full-width pane, otherwise null (caller falls
 * back to splitting next to the parent).
 */
export function selectZellijPlacement(
  panes: ZellijPaneSnapshot[],
  parentPaneId: number,
  minColumns = DEFAULT_ZELLIJ_SUBAGENT_MIN_COLUMNS,
  minRows = DEFAULT_ZELLIJ_SUBAGENT_MIN_ROWS,
): ZellijPlacementPlan | null {
  const tabInfo = zellijTabPanesForParent(panes, parentPaneId);
  if (!tabInfo) return null;

  const zellijSplitCandidates = tabInfo.tabPanes
    .map((pane) => ({ pane, splitDirection: predictZellijSplitDirection(pane) }))
    .filter(
      (candidate): candidate is { pane: ZellijPaneSnapshot; splitDirection: ZellijSplitDirection } =>
        candidate.splitDirection !== null &&
        canSplitZellijPane(candidate.pane, ZELLIJ_MIN_TERMINAL_WIDTH, ZELLIJ_MIN_TERMINAL_HEIGHT),
    );

  const safeSplitCandidates = zellijSplitCandidates.filter((candidate) =>
    canSplitZellijPane(candidate.pane, minColumns, minRows),
  );

  // Split creation is tab-scoped, so Zellij chooses the concrete split pane.
  // Only split when every pane Zellij might split would remain usable.
  if (zellijSplitCandidates.length > 0 && safeSplitCandidates.length === zellijSplitCandidates.length) {
    const splitTarget = safeSplitCandidates.sort((a, b) => paneArea(b.pane) - paneArea(a.pane))[0];
    return {
      mode: "split",
      anchorPaneId: splitTarget.pane.id,
      targetPaneId: splitTarget.pane.id,
      tabId: tabInfo.parentPane.tab_id!,
      splitDirection: splitTarget.splitDirection,
    };
  }

  return selectZellijStackPlacement(panes, parentPaneId);
}

function readZellijPanes(): ZellijPaneSnapshot[] {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const output = zellijActionSync(["list-panes", "--json", "--geometry", "--state", "--tab"]);
      if (!output.trim()) {
        throw new Error("Unexpected zellij list-panes output: empty");
      }
      const parsed = JSON.parse(output);
      if (!Array.isArray(parsed)) {
        throw new Error("Unexpected zellij list-panes output: not an array");
      }
      return parsed as ZellijPaneSnapshot[];
    } catch (error) {
      lastError = error;
      if (attempt < 2) sleepSync(50);
    }
  }
  throw lastError;
}

// ── Pane creation ──

/**
 * Run `new-pane` with the first arg variant that succeeds. Later variants drop
 * the placement flags old zellij builds reject, so creation still works (just
 * with default placement) on versions older than the flags.
 */
function zellijNewPane(variants: string[][], surface?: string): string {
  let lastError: unknown;
  for (const args of variants) {
    try {
      return parseZellijPaneSurface(zellijActionSync(args, surface).trim(), "new-pane");
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

function zellijNameArgs(name: string): string[] {
  // process.cwd() is explicit: CLI-issued panes would otherwise follow
  // zellij's own default cwd policy rather than the caller's.
  return ["--name", name, "--cwd", process.cwd()];
}

/** Direct fallback: right split next to the parent pane (the CLI's own pane). */
function createZellijNeighborPane(name: string): string {
  return zellijNewPane([
    ["new-pane", "--direction", "right", "--near-current-pane", "--no-focus", ...zellijNameArgs(name)],
    ["new-pane", "--direction", "right", ...zellijNameArgs(name)],
  ]);
}

function createZellijTiledPane(name: string, tabId: number): string {
  return zellijNewPane([
    ["new-pane", "--tab-id", String(tabId), "--no-focus", ...zellijNameArgs(name)],
    ["new-pane", "--tab-id", String(tabId), ...zellijNameArgs(name)],
  ]);
}

/**
 * Stacked placement: open a full-width pane stacked on the anchor pane.
 * `--near-current-pane` is relative to the pane the command is issued from,
 * which is the anchor pane via the ZELLIJ_PANE_ID env override.
 */
function createZellijStackedPane(name: string, anchorSurface: string): string {
  return zellijNewPane(
    [
      ["new-pane", "--stacked", "--near-current-pane", "--no-focus", ...zellijNameArgs(name)],
      ["new-pane", "--stacked", ...zellijNameArgs(name)],
    ],
    anchorSurface,
  );
}

// ── Surface lock ──
// Parallel spawns each consult list-panes and then create a pane; without a
// lock two spawns can act on the same stale placement snapshot and pile panes
// into the same anchor. mkdir() is atomic, so a lock directory is enough.

function zellijSurfaceLockPath(): string {
  const session = (process.env.ZELLIJ_SESSION_NAME ?? process.env.ZELLIJ ?? "default").replace(
    /[^A-Za-z0-9_.-]/g,
    "_",
  );
  return join(tmpdir(), `pi-zellij-surface-${session}.lock`);
}

function withZellijSurfaceLock<T>(callback: () => T): T {
  const lockPath = zellijSurfaceLockPath();
  const deadline = Date.now() + 10000;

  while (true) {
    try {
      mkdirSync(lockPath);
      writeFileSync(join(lockPath, "owner"), `${process.pid}\n`);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") throw error;

      try {
        if (Date.now() - statSync(lockPath).mtimeMs > 30000) {
          rmSync(lockPath, { recursive: true, force: true });
          continue;
        }
      } catch {}

      if (Date.now() > deadline) {
        throw new Error(`Timed out waiting for zellij surface lock: ${lockPath}`);
      }
      sleepSync(50);
    }
  }

  try {
    return callback();
  } finally {
    rmSync(lockPath, { recursive: true, force: true });
  }
}

// ── Surface creation ──

function createZellijSurfaceUnlocked(name: string): string {
  const parentPaneIdRaw = process.env.ZELLIJ_PANE_ID;
  const parentPaneId = parentPaneIdRaw ? Number(parentPaneIdRaw) : NaN;
  const minColumns = envPositiveInteger(
    "PI_SUBAGENT_ZELLIJ_MIN_COLUMNS",
    DEFAULT_ZELLIJ_SUBAGENT_MIN_COLUMNS,
  );
  const minRows = envPositiveInteger("PI_SUBAGENT_ZELLIJ_MIN_ROWS", DEFAULT_ZELLIJ_SUBAGENT_MIN_ROWS);

  // A list-panes failure (older zellij, permission hiccup) only downgrades
  // placement to the plain neighbor split — spawning itself must not fail.
  let plan: ZellijPlacementPlan | null = null;
  if (Number.isInteger(parentPaneId)) {
    try {
      plan = selectZellijPlacement(readZellijPanes(), parentPaneId, minColumns, minRows);
    } catch {}
  }

  if (plan?.mode === "split") {
    try {
      return createZellijTiledPane(name, plan.tabId);
    } catch {}
  }

  if (plan?.mode === "stack") {
    try {
      return createZellijStackedPane(name, `pane:${plan.targetPaneId}`);
    } catch {}
  }

  return createZellijNeighborPane(name);
}

/**
 * Create a new subagent pane using the safest available placement
 * (tiled split → stacked pane → neighbor split). Returns a `pane:<n>` surface.
 */
export function createZellijSurface(name: string): string {
  return withZellijSurfaceLock(() => createZellijSurfaceUnlocked(name));
}

/**
 * Create a new split in the given direction from an optional source pane.
 * zellij only accepts right/down directions; left/up are created as right/down
 * and then moved (best-effort layout polish).
 */
export function createZellijSurfaceSplit(
  name: string,
  direction: "left" | "right" | "up" | "down",
  fromSurface?: string,
): string {
  const directionArg = direction === "left" || direction === "right" ? "right" : "down";
  const args = ["new-pane", "--direction", directionArg, ...zellijNameArgs(name)];

  const surface = zellijNewPane(
    [
      [...args, "--no-focus"],
      args,
    ],
    fromSurface,
  );

  if (direction === "left" || direction === "up") {
    try {
      zellijActionSync(["move-pane", direction], surface);
    } catch {
      // Optional layout polish.
    }
  }

  try {
    zellijActionSync(["rename-pane", name], surface);
  } catch {
    // Optional.
  }

  return surface;
}

// ── Surface I/O ──

/**
 * Send a command string to a pane and execute it: characters typed literally,
 * then Enter (byte 13).
 */
export function sendZellijCommand(surface: string, command: string): void {
  zellijActionSync(["write-chars", command], surface);
  zellijActionSync(["write", "13"], surface);
}

/**
 * Read the screen contents of a pane (sync). dump-screen prints the pane's
 * current viewport; we keep the last `lines` lines to match the tmux
 * capture-pane semantics the rest of the extension expects.
 */
export function readZellijScreen(surface: string, lines = 50): string {
  const raw = zellijActionSync(["dump-screen"], surface);
  return tailLines(raw, lines);
}

/**
 * Read the screen contents of a pane (async).
 */
export async function readZellijScreenAsync(surface: string, lines = 50): Promise<string> {
  const raw = await zellijActionAsync(["dump-screen"], surface);
  return tailLines(raw, lines);
}

/**
 * Close a pane.
 */
export function closeZellijSurface(surface: string): void {
  zellijActionSync(["close-pane"], surface);
}

/**
 * The zellij backend, consumed by mux.ts.
 */
export const zellijBackend = {
  createSurface: createZellijSurface,
  createSurfaceSplit: createZellijSurfaceSplit,
  sendCommand: sendZellijCommand,
  readScreen: readZellijScreen,
  readScreenAsync: readZellijScreenAsync,
  closeSurface: closeZellijSurface,
};

// Exported for unit tests (no zellij binary needed).
export const __zellijTest__ = {
  zellijActionArgs,
  parseZellijPaneSurface,
  zellijPaneId,
  tailLines,
  selectZellijPlacement,
  selectZellijStackPlacement,
  predictZellijSplitDirection,
  canSplitZellijPane,
};
