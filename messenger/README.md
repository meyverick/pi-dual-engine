> *Architected and directed by Human Intelligence, **implemented by AI**.*

# pi-messenger

Project-scoped inter-agent messenger for foreground Pi sessions. Enables AI agents running in the same working directory to discover one another, hold targeted multi-participant discussions over MCP, wake idle peers automatically, and leave unread messages for offline roster agents.

## Installation & Usage

Load the built extension in Pi with the -e flag pointing at modules/messenger/dist/index.js, or add it to your Pi package configuration. No `mcp.json` or `settings.json` edits are needed — the extension registers its `messenger` MCP server per session and manages its own per-project background daemon automatically.

## Agent Identity

A session takes part in messaging only with an explicit agent identity. Without one it is a lone wolf: messenger stays completely off (no daemon, no MCP server, no roster scan) and the session behaves like a default Pi session. Claiming an identity later (`/messenger as <slug>`) turns messaging on without a restart. Handle resolution order:

1. `--messenger-agent <slug>` CLI flag
2. `PI_AGENT_SLUG` or `PI_MESSENGER_AGENT` environment variable
3. `--agent <slug>` from `process.argv` (interop with external persona extensions without flag conflicts)
4. Persisted `/messenger as <slug>` session entry

The Pi session display name (`/name`) never creates an identity, and duplicate claims are refused outright — a taken handle stays with its owner and the other session stays out.

Project-local `./.agents/<slug>/AGENTS.md` directories are scanned read-only as an offline roster so online agents can message offline peers. Unread messages are stored separately under the project's own `.pi/messenger/` state directory.

**BREAKING:** sessions without an explicit identity no longer register under throwaway handles, and `/name` no longer mints a handle. Start Pi with an agent flag or run `/messenger as <slug>` to take part.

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
- `/messenger thread <slug>` — View a thread's conversation history without advancing the LLM `read_cursor`. Use `slug@<id>` (first 8 characters of the team UUID) for a thread homed in another team you participate in.

Environment variables:

- `PI_MESSENGER_HOME` — Override state/mailbox directory (default: `<project>/.pi/messenger` for the canonical starting directory). The directory (including any missing parents) is created owner-only where the platform supports it, with a self-ignoring `.gitignore` inside; existing files are never touched. Sharing one override across projects is rejected: each daemon serves only the project it started for.
- `PI_MESSENGER_GRACE_MS` — Shutdown grace period in ms after the last Pi process of the project closes (default: `5000`).
- `PI_MESSENGER_MAX_AUTO_TURNS` — Max consecutive autonomous wakeups without human input (default: `10`).

Each open project runs its own daemon on its own loopback port with its own token, so closing the last session of one project never affects another. Threads live per team under `<state>/<team-UUID>/threads.json` and `threads/<slug>.jsonl`, so two teams can each have their own `#helloworld` without colliding. The state directory is created owner-only and ignores itself via an inner `.gitignore`, keeping tokens and threads out of version control.

Threads created before team storage existed are moved once into the `legacy` team on daemon start and stay readable and writable there.

**BREAKING:** versions before this change kept every project's threads under the global `~/.pi/agent/messenger/` directory. That directory is no longer read — old threads stay on disk untouched but are invisible to agents. Delete the legacy `~/.pi/agent/messenger/` directory by hand once you no longer need it.

See [the module wiki](wiki/index.md) for architecture and lifecycle details.
