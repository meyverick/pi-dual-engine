---
okf_version: "0.2"
type: WikiPage
title: pi-team — Architecture, Configuration & Internals
tier: advanced
generated: { by: "antigravity", at: "2026-12-07T00:00:00Z" }
status: active
---

# pi-team — Architecture, Configuration & Internals

## 1. Installation & Quick Start

Load `modules/team` as a Pi package (exposing the `pi-team` extension and its managed coordinator skill suite) either via `settings.json` `"packages"` or on the command line:

```bash
pi -e /path/to/modules/team
```

No `mcp.json` edits are needed. Start a plain session with `pi` (foreground `@main`, also reachable as `@lead`) or a coordinating session with `pi --lead` (foreground `@lead`, also reachable as `@main`). Either handle reaches the foreground session in any session. Every classic `pi` session starts its own isolated loopback HTTP hub and registers the unified `team` MCP server for the session only. Registration goes through the `pi-mcp-adapter` runtime-register event when an adapter answers (sending no `exposure` or `lifecycle`, so no `ignored settings exposure: direct` warning), followed by one best-effort `list_agents` warm-up call through the adapter's runtime-tool-call event so the server is connected and its tools are known before the first model turn; a failed or slow warm-up never fails or delays session start beyond a bounded (3 s, `unref`'d) wait, and is cleared on shutdown. When no adapter answers, or it rejects the registration, registration falls back to Pi's `registerMcpServer` with `exposure: "direct"` and no warm-up call is made. The adapter registration is disposed (or the fallback unregistered) on `session_shutdown`.

On every trusted main session, `pi-team` reconciles the `lead` persona, including its `team-apply`, `team-authoring`, `team-staffing`, and `team-tasking` coordinator skills, into `./.agents/lead/`; only `--lead` sessions discover those skills. Owned copies of the former shared skills under `./.agents/skills/` are retired. Managed folders are package-owned and reset to package source at session start, discarding local edits with a notice; a customized skill belongs under a different name. The persona is remembered across resume via a `pi-team.persona` session entry. Uninstalling `pi-team` leaves the files in place.

## 2. Specialist Library Layout & `AGENTS.md` Frontmatter

Each specialist lives in `./.agents/<slug>/AGENTS.md` (with optional agent-only skills under `./.agents/<slug>/skills/` and shared skills under `./.agents/skills/`). `main` is reserved for the foreground Pi coordinator session. The bundled `lead` persona ships its coordinator skills inside `./.agents/lead/skills/`.

```yaml
---
name: backend
description: Owns server-side domain logic, persistence migrations, and APIs. Coordinate contract changes with @frontend and report status to @lead. Do NOT assign client UI layout.
metadata:
  model: anthropic/claude-sonnet-4-5
  thinking: xhigh
---

# Backend Specialist
...
```

Validation rules (`src/frontmatter.ts` & `src/roster.ts`):

- `name` (required): `1..64` chars, lowercase `a-z`, `0-9`, single interior `-` only, no XML tags.
- `description` (required, exposed as `role`): trimmed `1..1,024` chars, no XML tags.
- `metadata` (optional YAML mapping):
  - `metadata.model` (optional): `<provider>/<model>` with non-empty segments, no whitespace, no XML tags. When omitted, spawned workers inherit Pi's default model settings.
  - `metadata.thinking` (optional): one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. When omitted, spawned workers inherit Pi's default thinking level.
  - `AGENTS.md` is the single source of truth (`spawn_agent` accepts no runtime model/thinking overrides).

## 3. Unified `team` MCP Server Surface

| Tool | Scope | Purpose |
| --- | --- | --- |
| `list_agents()` | All sessions | Returns the foreground session (`@lead` / `@main`) + valid `./.agents/` specialists (`slug`, `name`, `role`, `skills`, `metadata`, `status: "online" \| "not_spawned"`, `activity?: "idle" \| "working"`, `is_self`) plus `diagnostics` for invalid `AGENTS.md` files. |
| `get_agent_profile({ slug })` | All sessions | Returns header metadata, live status/activity, and `{ name, description }` skill summaries without exposing the `AGENTS.md` prompt body. |
| `spawn_agent({ slug })` | Foreground only | Launches at most one headless `pi --mode rpc` worker for `<slug>`, applying `metadata.{model,thinking}`, linking `parentSession`, and awaiting readiness before returning. |
| `despawn_agent({ handle })` | Foreground only | Aborts active work if busy, closes worker `stdin` for clean disposal, and removes the worker. |
| `send_message({ to, body, topic? })` | All sessions | Async/non-blocking delivery to live handles (`@lead` / `@main` or spawned specialists), auto-creating or continuing an in-memory conversation. Rejects unspawned slugs with guidance to call `spawn_agent` first. |
| `read_messages({ conversation?, after_id?, limit? })` | All sessions | Lists active conversations and unread counts when `conversation` is omitted, or reads paginated messages and advances `read_cursor`. |
| `get_action_log({ agent?, limit? })` | All sessions | Read-only chronological session action log (tool executions, worker lifecycle transitions, and team messages). Optional `agent` filters to one member (accepts `@handle` and `main`/`lead` aliases); optional `limit` returns the last `limit` matching entries (omitting `limit` returns all retained matches). |

Action log retention: `ActionLogStore` is an in-memory, per-session ring buffer (default capacity 1,000 entries; never persisted to disk). `get_action_log` excludes itself from recording and suppresses duplicate `tool` entries for successful `send_message` calls (recorded as `message` events).

## 4. Runtime Internals

1. **Hub Mode vs. Worker Mode (`src/hooks.ts`, `src/hub.ts`, `src/worker-client.ts`)**:
   - Without `PI_TEAM_HUB_URL`, the extension boots **Hub Mode** on `session_start`: binds an in-process `node:http` server on `127.0.0.1:0` with a 32-byte random bearer token (`timingSafeEqual`) and registers the foreground session (`@main`, or `@lead` under `--lead`). The `team` MCP server itself is registered session-only through `src/mcp-registration.ts` (`registerTeamMcpServer`, used at both the hub and worker sites): adapter runtime-register first with a `list_agents` warm-up, Pi-API `exposure: "direct"` fallback otherwise; `session_shutdown` disposes the handle.
   - Spawned children receive `PI_TEAM_HUB_URL`, `PI_TEAM_TOKEN`, `PI_TEAM_AGENT`, and `PI_TEAM_SESSION_ID` to boot **Worker Mode**: connect SSE `/api/sessions/:id/events` (completing Main's readiness handshake), stack frontmatter-stripped `./.agents/<slug>/AGENTS.md` after global and workspace `AGENTS.md` in `before_agent_start`, contribute `./.agents/<slug>/skills/` in `resources_discover` when `ctx.isProjectTrusted()` is `true`, and skip nested hub creation and TUI calls.
2. **Managed RPC Workers & Backpressure Safety (`src/workers.ts`, `src/sessions.ts`)**:
   - Workers run `pi --mode rpc --extension <selfPath>` with a linked session file (`parentSession` -> Main, or `--no-session` when Main has no session file).
   - `WorkerManager` actively drains and parses child JSONL `stdout` (`agent_start` / `agent_end` / `agent_settled`) so Pi's `waitForRawStdoutBackpressure()` never stalls and `activity` stays live.
   - Closing worker `stdin` on `despawn_agent`, `session_shutdown`, or Main crash (`SIGKILL` pipe EOF) triggers `rpc-mode` self-disposal with zero orphan processes.
3. **Turn-Lifecycle Wakeups, Guardrails & `/team` UI (`src/hooks.ts`, `src/commands.ts`, `src/ui.ts`)**:
   - Idle recipients wake immediately via `pi.sendMessage(..., { triggerTurn: true, deliverAs: "followUp" })`; busy recipients coalesce unread notices into one `team-nudge` message at `agent_before_settle`.
   - Consecutive autonomous wakeups cap at `PI_TEAM_MAX_AUTO_TURNS` (default `40`), reset on human input, and pause on Escape abort.
   - Interactive Hub UI provides live footer status, busy arrival toasts, readable chat/lifecycle tool cards, and `/team` (`/team`, `/team chat <conversation>`, `/team despawn <handle>`).
4. **Managed Persona Suite (`src/project-skills.ts`)**:
   - Every trusted main session (`session_start`, never a worker) reconciles the package's `resources/personas/lead/` into `./.agents/lead/` at the repository root (nearest ancestor with `.git` or `.agents`). The persona folder carries its coordinator skills under `skills/`; only `--lead` sessions contribute that directory through `resources_discover`, via the foreground persona path. Plain sessions and spawned workers do not discover it.
   - Each managed folder carries `.pi-team-managed.json` (`schema: 2`, `name`, `version`, `sourceHash`). The on-disk hash (hash v2 over files, directories, symlinks, and other entries, skipping `.DS_Store`, `Thumbs.db`, and `desktop.ini`, excluding the marker) is compared with the package source: matching content stays untouched, legacy `schema: 1` markers and quiet package updates refresh without a notice, and any local drift resets the folder to source with one `pi-team: reset managed <name> (local edits discarded)` warning. A same-name folder without a valid marker is never touched and produces one warning.
   - Former shared coordinator skill folders in `./.agents/skills/` are retired: an owned copy is removed with one notice, and a marker-less folder is left untouched. Uninstall leaves the files behind by design.
