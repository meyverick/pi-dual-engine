# pi-team

Minimal project-local agent persona loader and read-only team discovery MCP server for Pi. Launches Pi as a specific agent (`pi --agent <slug>`) using `./.agents/<slug>/AGENTS.md` and `./.agents/<slug>/skills/`, layered on top of your global `~/.pi/agent/AGENTS.md` and workspace `./AGENTS.md`.

## Installation & Usage

Load `pi-team` as a Pi package (loads both the extension and the bundled `team-member-creation` skill):

```bash
pi -e /path/to/modules/team --agent backend
```

Or add `/path/to/modules/team` to your Pi `settings.json` `"packages"`. To load only the extension file without bundled skills, pass `-e /path/to/modules/team/dist/index.js`.

## Project Layout & Required Frontmatter

```text
.agents/
└── backend/
    ├── AGENTS.md        # Required: YAML frontmatter (name, description) + agent prompt body
    └── skills/          # Optional: agent-specific skills (loaded when project is trusted)
        └── db-migrate/
            └── SKILL.md
```

Every `./.agents/<slug>/AGENTS.md` **must** begin with valid YAML frontmatter matching Pi's `SKILL.md` rules:

```markdown
---
name: backend-api
description: Owns REST APIs, database migrations, and service auth.
---

# Backend Instructions
...
```

- `name` (required): max 64 characters, lowercase `a-z`, `0-9`, and single interior hyphens (`-`) only, no XML tags.
- `description` (required, exposed as `role`): non-empty after trimming, max 1,024 characters, no XML tags.
- Starting Pi with an **unknown** or **invalid-frontmatter** `--agent <slug>` fails fast with exit code `1`, printing diagnostics to `stderr` before any LLM call runs.
- Shares the exact `./.agents/<slug>/AGENTS.md` convention with `pi-messenger` and emits `agent:identity` on the Pi event bus so both extensions stay in sync.

## Team MCP Server (`list_team` & `get_agent_profile`)

`pi-team` automatically registers a read-only stdio MCP server (`team`) per Pi session on `session_start` (without mutating `mcp.json`) and unregisters it on `session_shutdown`.

Exposed tools:

- `list_team()` — Returns `{ agents: [{ slug, name, role, skills, is_self }], diagnostics }` for every valid agent in `./.agents/`, skipping invalid agents with diagnostic warnings.
- `get_agent_profile(slug)` — Returns `{ slug, name, role, is_self, skills: [{ name, description }] }` (header metadata and skill summaries only; never exposes the `AGENTS.md` prompt body).

### Standalone Usage (External MCP Clients)

Any MCP-capable client (Claude Code, Codex, Cursor, etc.) can run the bundled stdio server directly:

```json
{
  "mcpServers": {
    "team": {
      "command": "node",
      "args": ["/path/to/modules/team/dist/mcp.js", "/path/to/your/project"]
    }
  }
}
```

Optionally pass `--self <slug>` after `<project-dir>` to mark one agent with `is_self: true`.

## Bundled Skill (`team-member-creation`)

When loaded as a Pi package (`pi -e /path/to/modules/team` or via `"packages"` in `settings.json`), `pi-team` ships the project- and language-agnostic `team-member-creation` skill (`skills/team-member-creation/SKILL.md`), invocable directly via `/skill:team-member-creation`. It guides agents through auditing `./.agents/` via `mcp__team__*` + `mcp__messenger__list_agents`, designing strict frontmatter and peer-routing role descriptions, creating/upgrading/splitting/retiring teammates upon explicit user approval, and verifying zero MCP diagnostics post-mutation.

## Example Team (`examples/delivery-team/`)

See [examples/delivery-team/README.md](examples/delivery-team/README.md) for a copy-ready 3-agent starter team (`lead`, `backend`, `frontend`) with `lead` skills (`team-staffing`, `team-propose`, `team-dispatch`) demonstrating the full OpenSpec + `pi-team` + `pi-messenger` customer delivery workflow.

## Interactive Command

- `/agent` — Show active persona and available project agents.
- `/agent <slug>` — Validate and switch persona (persists to session and triggers `/reload` so skills and `--self` update).
- `/agent off` — Clear the active persona and reload back to default Pi.

See [the module wiki](wiki/index.md) for stacking, validation, and MCP registration internals.
