# pi-interactive-subagents

Async subagents for [pi](https://github.com/badlogic/pi-mono), running in terminal multiplexer panes — or as detached headless processes when no multiplexer is available. Spawn a sub-agent, keep working in the main session, and get the result steered back when it finishes. Fully non-blocking.

Supported multiplexers: **tmux**, **zellij** (≥ 0.44), and **herdr**. See [Acknowledgements](#acknowledgements) for the upstream project, which also supports cmux and WezTerm.

## Headless mode

When pi is not running inside a multiplexer (or `PI_SUBAGENT_MUX=headless` is set), subagents are spawned as **detached processes** instead of panes:

- The same launch script runs as a `setsid` process group, so the subagent survives the parent pi, the terminal, and a dead multiplexer.
- stdout/stderr go to a log under the session's `artifacts/<id>/headless-logs/`; the completion sentinel lands there like on a pane screen.
- A `<sessionFile>.headless` lock records the live pid. If the parent dies mid-run, a restarted parent that resumes the same session refuses to double-run it ("still running headless, pid N") and clears the lock once the process exits on its own.
- Running headless subagents **cannot be steered** (a one-shot run has no input); `ask_question` is denied. Finished ones resume by name as usual — a fresh detached run with the same sandbox snapshot.
- Spawning from a `pi -p` parent works the same way, but the parent exits after its turn, so the watcher cannot deliver the result to that parent; the child still completes on its own, and a later session resuming the same parent session can pick it up.

## How it works

`subagent()` returns immediately. The sub-agent runs in its own pane next to the parent pi pane — pane creation never steals keyboard focus. A live widget above the input tracks every running sub-agent, and when one finishes, its result is steered into the main session as a notification that triggers a new turn.

```
╭─ Subagents ──────────────────────────── 2 running ─╮
│ 00:23  scout      active · bash 7m                 │
│ 00:45  scout-2    waiting 2m                       │
╰────────────────────────────────────────────────────╯
```

Spawn several in parallel — they run concurrently and steer results back independently as each finishes.

Pane placement per backend:

- **tmux** — a right split off the parent pi pane. Panes are re-balanced with an `even-horizontal` layout after every spawn and exit (debounced); configure it via `tmux.layout` in `subagents.json` (below).
- **zellij** — zellij splits the focused pane and has no runtime layouts, so each spawn picks the safest placement: split the largest pane in the tab when the halves stay comfortably sized (≥ 50×10, tunable via `PI_SUBAGENT_ZELLIJ_MIN_COLUMNS` / `PI_SUBAGENT_ZELLIJ_MIN_ROWS`), otherwise a full-width stacked pane, otherwise a right split next to the parent pane. Panes are named after the sub-agent. Requires zellij ≥ 0.44 (pane-scoped CLI actions).
- **herdr** — a right split of the parent pane (`pane split`), labeled with the sub-agent's name. Pane ids stay valid even if you move panes in herdr's UI.
- **headless** — no pane: a detached process group writing to a log file (see [Headless mode](#headless-mode)). Auto-selected when no pane multiplexer is detected; force with `PI_SUBAGENT_MUX=headless` to keep subagents alive across tmux restarts.

If your shell startup is slow and launch commands get dropped before the prompt is ready, raise the delay:

```bash
export PI_SUBAGENT_SHELL_READY_DELAY_MS=2500   # default: 500
```

If pi is nested inside more than one multiplexer (env vars from an outer one leak into inner panes), force a backend:

```bash
export PI_SUBAGENT_MUX=tmux   # or zellij | herdr | headless
```

## Tools

| Tool | Description |
| --- | --- |
| `subagent` | Spawn a sub-agent in a dedicated multiplexer pane (async) |
| `subagent_message` | Message a sub-agent by name — steers it if running, resumes its session if finished |
| `subagents_list` | List available agent definitions |
| `ask_question` | *(sub-agent sessions only)* Ask the orchestrator a question and wait for the reply |

There is also a `/subagent <agent> <task>` command for spawning directly.

### Spawning

```typescript
subagent({ agent: "my-agent", task: "Analyze the auth module" });
subagent({ agent: "worker", name: "dark-mode", task: "Implement the dark mode toggle" });
```

| Parameter | Type | Default | Description |
| --------- | ---- | ------- | ----------- |
| `agent` | string | required | Which agent to spawn (must be known and permitted) |
| `task` | string | required | Task prompt |
| `name` | string | agent name | Display name for the pane and widget. Must be unique — duplicates are auto-suffixed (`scout`, `scout-2`, …) |
| `model` | string | agent's model | Override the model for this spawn |
| `cwd` | string | agent's `cwd` | Working directory (see [Role folders](#role-folders)) |

### Messaging

`subagent_message` is addressed **by name only**. Names are unique per session and persist after a sub-agent finishes, so the same name works either way:

```typescript
subagent_message({ name: "my-agent", message: "Also check the auth middleware" });
```

- **Running** — the message is typed into the live pane (newlines flattened) and picked up at the next turn boundary. The call returns immediately; the eventual completion still arrives as a steer message.
- **Finished** — the session is resumed with the message as the follow-up task, like a fresh spawn: fire-and-forget, always autonomous, result steered back later. The resumed run reclaims its original name.

Every spawn records name → session file in `artifacts/<sessionId>/subagent-registry.json`, so names stay addressable across pi restarts. A nested sub-agent that spawns children gets its own registry keyed by its own session id. Resume is refused with a clear error (listing known names) if the name isn't registered, the session file is gone, or the session predates sandboxed resume.

**Resume replays the original sandbox.** At spawn time the fully-resolved loadout — tool allowlist, backing extensions, model, thinking level, system prompt, spawn whitelist, cwd — is snapshotted to `<session>.loadout.json`. Resume rebuilds the exact same restricted process from that snapshot rather than relaunching unrestricted.

### ask_question

A sub-agent can ask its orchestrator a single freeform question when requirements are ambiguous or a decision materially affects the work. The session **stays open** (parked as `waiting`) instead of exiting; the parent is notified with the sub-agent's name, replies via `subagent_message({ name, message })`, and the reply arrives as the sub-agent's next turn. Parallel questions are supported — each waiting sub-agent has its own name.

If the reply arrives while the sub-agent is still mid-turn, it is absorbed into the current turn — either way the question is marked answered and the session exits normally when the work is done. If the parent never replies, the pane stays open until a human closes it. Only available inside sub-agent sessions.

## Agents

No agents ship with the extension. Place a `.md` file in `.pi/agents/` (project) or `~/.pi/agent/agents/` (global). Discovery priority: **project > global > package-bundled** — same-name files in higher-priority directories override lower ones.

```markdown
---
name: my-agent
description: Does something specific
model: openrouter/z-ai/glm-5.3
thinking: medium
tools: read, edit, write, safe_bash, web_search
session-mode: lineage-only
auto-exit: true
---

You are a specialized agent that does X...
```

### Frontmatter reference

| Field | Type | Description |
| ----- | ---- | ----------- |
| `name` | string | Agent name (used in `agent: "my-agent"`) |
| `description` | string | Shown in `subagents_list` |
| `model` | string | Default model |
| `thinking` | string | `minimal`, `low`, `medium`, or `high` |
| `tools` | string | Strict tool allowlist. Built-ins: `read`, `write`, `edit`, `bash`, `grep`, `find`, `ls`. Extension-backed: `web_search`, `web_fetch`, `safe_bash`, `video_extract`, `youtube_search`, `google_image_search`. Only the extensions backing the listed tools are loaded into the child |
| `subagent_agents` | string | Comma-separated agent names this agent may spawn. **Presence of this field grants the spawning toolset** (`subagent`, `subagent_message`, `subagents_list`) and restricts spawn targets to the list. Omit it and the agent cannot spawn at all |
| `skills` | string | Comma-separated skill names to auto-load |
| `session-mode` | string | `standalone` (default), `lineage-only`, or `fork` — see below |
| `system-prompt` | string | `append` or `replace`: pass the body as the child's `--append-system-prompt` / `--system-prompt`. Omit and the body is prepended to the task prompt instead |
| `auto-exit` | boolean | Auto-shutdown when the agent finishes (see below) |
| `interactive` | boolean | Whether stall/recovery transitions wake the parent (see below) |
| `cwd` | string | Default working directory |
| `disable-model-invocation` | boolean | Hide from `subagents_list`; still spawnable by explicit name |
| `cli` | string | `claude` runs the agent via the Claude Code CLI instead of pi |

### session-mode

- `standalone` — fresh session, no lineage link to the caller (default)
- `lineage-only` — fresh session with `parentSession` linkage for discovery/fork UX, but no copied turns
- `fork` — child session seeded with the caller's conversation context

### auto-exit

With `auto-exit: true`, the session shuts down when the agent's turn ends — the agent just writes its final message and stops (there is no "done" tool). The last assistant message becomes the summary returned to the parent. Recommended for all autonomous agents.

Notes:

- **Manual input does not strand an auto-exit sub-agent.** If a human types into the pane, the session still closes once that turn completes normally — only an escape/abort leaves it open.
- **Auto-exit is suppressed while work is in flight:** the session parks as `waiting` instead of exiting when an `ask_question` is still unanswered, or when the agent's own child sub-agents are still running (a worker can stop after dispatching children and stays open until the last result returns).

### interactive

Controls whether `stalled`/`recovered` status transitions send a steer message to the parent session. Defaults to the inverse of `auto-exit`: autonomous agents get stall pings; user-driven agents stay quiet (the user is already working in that pane — the widget still updates). Set explicitly to override.

## Tool access control

Access is **whitelist-only**. Every sub-agent process is launched with `--no-extensions` (extension discovery disabled) and `--tools <allowlist>`; only the extensions backing the listed tools are loaded back in explicitly. There is no default toolset and no deny-list — an agent gets exactly what its frontmatter lists. The restriction survives resume via the loadout snapshot.

Spawns must name a known agent at **every** depth. A top-level session may spawn anything discoverable; a sub-agent may only spawn the agents in its `subagent_agents` list (enforced via `PI_SUBAGENT_ALLOWED`). There is no agentless spawn route, so a child can never escalate to a full-toolset profile by omitting its agent.

Extensions can register additional tools for sub-agents at runtime via `registerToolExtension(name, path)` on the `__pi_interactive_subagents` process global.

Native MCP (pi ≥ 0.99): allowlisting `codemode`, `tool_search`, or the legacy `mcp` alias makes the spawn load the built-in MCP stack explicitly (`-e builtin:mcp -e builtin:codemode -e builtin:tool-search`), since `--no-extensions` disables built-in extensions as well. The servers themselves still come from the usual `mcp.json`.

## Role folders

`cwd` starts a sub-agent in a directory with its own config, so role-specific setups (CLAUDE.md, skills, extensions) apply:

```
project/
└── agents/
    ├── game-designer/   ← CLAUDE.md, .pi/…
    └── sre/             ← CLAUDE.md, .pi/…
```

```typescript
subagent({ agent: "worker", cwd: "agents/sre", task: "Review the deployment pipeline" });
```

Set a per-agent default with `cwd:` in frontmatter.

## Status widget & configuration

The widget tracks each sub-agent from a runtime activity snapshot written by the child: `starting`, `active` (turn/provider/tool work), `waiting` (open for input or another stage), `stalled` (no valid snapshot for too long), or `running` (fallback). Sub-agent sessions also show their own tools widget — toggle it with `Ctrl+Alt+O`. Completion messages expand with `Ctrl+O`.

Extension behavior is configured via an optional JSON file at pi's standard extension config location, `~/.pi/agent/extensions/subagents.json` (resolved with `getAgentDir()`, so `PI_CODING_AGENT_DIR` and rebranded distributions are respected). Create it only to override defaults — `subagents.json.example` in the repo is a template; every section is optional and missing sections use built-in defaults:

```json
{
  "status": { "enabled": true },
  "tmux": { "layout": "even-horizontal" }
}
```

`tmux.layout` controls how sub-agent panes are arranged under the **tmux backend** (tmux re-applies it after every spawn/exit, so panes stay balanced). The zellij and herdr backends manage pane placement themselves and ignore this section. Valid values — same names as tmux's own layouts (`Ctrl+b` `Alt+1..5`):

| Layout | Arrangement |
| --- | --- |
| `even-horizontal` | equal columns (default) |
| `even-vertical` | equal rows |
| `main-horizontal` | large pane on top, rest stacked below |
| `main-vertical` | large pane on the left, rest in a column |
| `tiled` | compact grid |

Invalid config fails fast at startup: unknown keys and bad values are rejected with the offending file path and the list of valid values.

## RPC hosts (T3 Code & friends)

When pi runs in RPC mode (e.g. driven by [T3 Code](https://github.com/pingdotgg/t3code)), the extension additionally publishes the widget state as a machine-readable snapshot — a `PI_SUBAGENT_ASYNC_JSON:` line in the `subagent-async` widget — using the de-facto pi subagent wire protocol (`pi-subagents.async-status-snapshot` v1). RPC clients parse it to render native subagent cards with agent name, model, state, and elapsed time. Nothing changes in TUI mode: the JSON snapshot is only emitted over the rpc extension-UI channel.

State mapping: `starting → queued`, `active/running → running`, `waiting → paused`, pane-observed `done → complete`; exits map to `complete`/`failed`, cancellation to `stopped`. Note this projection is read-only on the host side — spawning, steering, and results still flow through this extension's own tools; it does not create host-side child threads.

The `subagent` tool result details carry the fields hosts track on: `asyncId` (the run id used as the snapshot key), `results: []` (empty — an async launch has no synchronous child results), and `mode: "single"`. Hosts require `details.results` to be an array before they read `asyncId`; omitting it makes them skip the run entirely (in T3 Code's pi adapter the early return happens before `asyncId` is ever consulted, so cards never render).

**Verified with T3 Code** (desktop and mobile). Cards render live in the work log while the run is active (agent name, model, live timer, state dot); once the parent turn settles, terminal cards fold into the turn's collapsed work-log group ("Worked for Xs") — expand it to see them. Cards are display-only: host-side subagents have no child thread to open (the platform declares `exposesSubagentThreadIds: false`), so live progress lives in the multiplexer pane and conversation happens through `subagent_message`.

## Requirements

- [pi](https://github.com/badlogic/pi-mono)
- One supported terminal multiplexer:
  - [tmux](https://github.com/tmux/tmux)
  - [zellij](https://zellij.dev) ≥ 0.44
  - [herdr](https://herdr.dev)

Start pi inside one of them:

```bash
tmux new -A -s pi 'pi'   # or
zellij --session pi      # then run: pi   (or)
herdr                    # then run: pi
```

pi auto-detects the multiplexer it runs inside. Set `PI_SUBAGENT_MUX=tmux|zellij|herdr` to force one — useful for nested setups (herdr inside tmux, tmux inside herdr, …) where auto-detection can't tell which multiplexer is the innermost. Detection order without the override: tmux → zellij → herdr.

## Acknowledgements

Forked from [HazAT/pi-interactive-subagents](https://github.com/HazAT/pi-interactive-subagents), which originated the subagent architecture, the multi-multiplexer surface layer (its zellij and placement logic informs this repo's zellij backend), and the status widget; its supervision features were inspired by [RepoPrompt](https://repoprompt.com/).

## License

MIT
