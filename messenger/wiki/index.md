# pi-messenger Architecture & Lifecycle

`pi-messenger` splits into two TypeScript bundles built from `modules/messenger/`:

1. **`dist/index.js` (Pi Extension)** — Runs inside each Pi session. Stays fully inert for sessions without an explicit agent identity (no daemon, no MCP server, no roster scan). For identified sessions it defers all background work until `session_start`, adopts or launches the per-project daemon, attaches a persistent SSE stream, registers the `messenger` Streamable HTTP MCP server for that session, wires turn-lifecycle hooks (`agent_before_settle`, idle wakeups, `session_start` offline catch-up), and renders live foreground TUI status/chat cards. Acquiring an identity later (`/messenger as`, agent persona events) activates messaging without a restart.
2. **`dist/daemon.js` (Per-Project Daemon)** — One loopback HTTP server per project (`127.0.0.1:0`, bearer-token authenticated via the project's `.pi/messenger/daemon.json` mode `0600`). All state — `daemon.json`, `startup.lock`, `teams.json`, and per-team `<team-UUID>/threads.json` plus `threads/<slug>.jsonl` — lives in `<project>/.pi/messenger/` and is never shared with another project. Exposes `/mcp` (stateless Streamable HTTP) and `/api/sessions/*` (SSE push + session registry + read-only inspection), rejects registrations from any other directory, and shuts down cleanly after a reload grace period (`PI_MESSENGER_GRACE_MS`) when zero live Pi sessions of its project remain.

Thread references take the form `slug` (resolved in the caller's team first, then in the unique other team where the caller participates) or `slug@<id>` (first eight characters of the team UUID, resolved by unique prefix). The flat pre-team layout is moved once into the member-less `legacy` team at daemon start.

## Building, Team, and Room

Think of a project as a building, a team as a room you share with teammates, and a session as your own chair:

- **Building** — the project. One daemon, one `.pi/messenger/` directory, one `teams.json` registry. The daemon serves every team in the building but never mixes them.
- **Team** — a set of sessions that see each other's online presence, share threads, and push live nudges to each other. A session belongs to exactly one team. A session with no team membership is a team of one: it sees only itself and nobody sees it. Teams are visibility scopes for cooperating sessions of one user, not a security boundary — `teams.json` is a plain file in the project.
- **Room** — one live Pi session with one agent handle. Presence, delivery, and thread namespaces are all keyed by team, so two teams can each have their own `#helloworld` without colliding.

Push delivery (idle wakeups, arrival toasts, `agent_before_settle` nudges that advance `notified_cursor`) goes only to participants in the thread's home team. Sessions outside that team still get its messages through the pull paths: the unread catch-up at `session_start` and the next turn boundary.

The address book (`./.agents/<slug>/AGENTS.md`) stays building-wide: any identified session may message any roster slug, and offline roster agents receive the message when they next start. Roster entries never reveal live presence outside the caller's team — a slug running in another team shows as `offline`.

Fork, clone, and `/new` mint a new Pi session identity, so the resulting session always starts alone in a fresh team of one and must be linked explicitly to rejoin a team.

Spawning teammates works through the synchronous `messenger:member-add` event contract. The team extension emits `{ members, done }`; the messenger handler assigns `payload.done` synchronously, before any `await`, to the in-flight bind promise when the session is active, or to a rejecting promise when messenger is loaded but inactive. If no handler is registered at all, the team command keeps the created sessions as persona-only children and reports that no team was formed. Team membership is server-side (`teams.json`), written only by the daemon, and is not a security boundary: anyone able to read the project directory can read it.

## Dual-Cursor Watermarks

Each `(thread, agent)` tracks two separate cursors:

- `notified_cursor` — Advanced when a hook delivers a nudge (`agent_before_settle`, idle wakeup, or `session_start`). Prevents duplicate nudges.
- `read_cursor` — Advanced only when the agent calls `read_thread`. Keeps unread counts accurate until messages are actually read.
