# pi-messenger Architecture & Lifecycle

`pi-messenger` splits into two TypeScript bundles built from `modules/messenger/`:

1. **`dist/index.js` (Pi Extension)** — Runs inside each Pi session. Defers all background work until `session_start`, adopts or launches the shared daemon, attaches a persistent SSE stream, registers the `messenger` Streamable HTTP MCP server for that session, wires turn-lifecycle hooks (`agent_before_settle`, idle wakeups, `session_start` offline catch-up), and renders live foreground TUI status/chat cards.
2. **`dist/daemon.js` (Per-Project Daemon)** — One loopback HTTP server per project (`127.0.0.1:0`, bearer-token authenticated via the project's `.pi/messenger/daemon.json` mode `0600`). All state — `daemon.json`, `startup.lock`, `threads.json`, `threads/<slug>.jsonl` — lives in `<project>/.pi/messenger/` and is never shared with another project. Exposes `/mcp` (stateless Streamable HTTP) and `/api/sessions/*` (SSE push + session registry + read-only inspection), rejects registrations from any other directory, and shuts down cleanly after a reload grace period (`PI_MESSENGER_GRACE_MS`) when zero live Pi sessions of its project remain.

## Dual-Cursor Watermarks

Each `(thread, agent)` tracks two separate cursors:

- `notified_cursor` — Advanced when a hook delivers a nudge (`agent_before_settle`, idle wakeup, or `session_start`). Prevents duplicate nudges.
- `read_cursor` — Advanced only when the agent calls `read_thread`. Keeps unread counts accurate until messages are actually read.
