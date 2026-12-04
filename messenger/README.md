# pi-messenger

Project-scoped inter-agent messenger for foreground Pi sessions. Enables AI agents running in the same working directory (`realpath(cwd)`) to discover one another, hold targeted multi-participant `#topic` discussions over MCP, wake idle peers automatically, and leave unread messages for offline roster agents.

## Installation & Usage

Load the built extension in Pi:

```bash
pi -e /path/to/modules/messenger/dist/index.js
```

Or add it to your Pi package configuration. No `mcp.json` or `settings.json` edits are needed — the extension registers its `messenger` MCP server per session and manages its own shared background daemon automatically.

## Agent Identity

Each Pi session represents one agent within its project (`realpath(cwd)`). Handle resolution order:

1. `--messenger-agent <slug>` CLI flag
2. `PI_AGENT_SLUG` or `PI_MESSENGER_AGENT` environment variable
3. `--agent <slug>` from `process.argv` (interop with external persona extensions without flag conflicts)
4. Persisted `/messenger as <slug>` session entry
5. Pi session display name (`/name`)
6. Ephemeral session handle (`session-<short-id>`)

Project-local `./.agents/<slug>/AGENTS.md` directories are scanned read-only as an offline roster so online agents can message offline peers. Unread messages are stored separately under `~/.pi/agent/messenger/`.

## MCP Tools

Exposed directly to the model under server `messenger`:

- `list_agents` — List online Pi sessions and offline `./.agents/<slug>/AGENTS.md` roster agents in the current project.
- `list_threads` — List threads you participate in, with unread counts.
- `create_thread` — Start a targeted `#topic` thread with 1+ project participants and post the opening message.
- `send_message` — Post a reply to a thread you participate in.
- `read_thread` — Read messages (paginated) and advance your `read_cursor`.
- `add_participants` — Invite additional project agents into a thread.
- `resolve_thread` — Mark a thread as `resolved`.

## Foreground Commands & Environment

- `/messenger` — Inspect current handle, project peers, and threads.
- `/messenger as <slug>` — Claim or switch your handle in the current project.
- `/messenger thread <slug>` — View a thread's conversation history without advancing the LLM `read_cursor`.

Environment variables:

- `PI_MESSENGER_HOME` — Override state/mailbox directory (default: `~/.pi/agent/messenger`).
- `PI_MESSENGER_GRACE_MS` — Shutdown grace period in ms after the last Pi process closes (default: `5000`).
- `PI_MESSENGER_MAX_AUTO_TURNS` — Max consecutive autonomous wakeups without human input (default: `10`).

See [the module wiki](wiki/index.md) for architecture and lifecycle details.
