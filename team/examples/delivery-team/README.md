# Delivery Team Example (`lead` + `backend` + `frontend`)

Copy-ready `.agents/` starter team demonstrating the 4-stage customer delivery workflow powered by `pi-team`, `pi-messenger`, and OpenSpec.

## Roster

- **`@lead`** (`.agents/lead/AGENTS.md`) — Customer-facing main interlocutor and delivery coordinator (does not edit application code directly). Owns three agent-only skills:
  - `/skill:team-staffing` — Read-only roster audit via `mcp__team__list_team()` and `mcp__team__get_agent_profile(slug)` producing a Ready / Needs Upgrade / Missing Role report (handing off approved roster edits to `/skill:team-member-creation`).
  - `/skill:team-propose` — Planning-only multi-change OpenSpec generator creating one validated change per required specialist with `Owner`, `Depends on`, and shared interface contracts.
  - `/skill:team-dispatch` — Checks live presence via `mcp__messenger__list_agents()`, opens one `pi-messenger` thread per `(agent, change)` directing each specialist to run `openspec-apply-change <change-id>`, sequences dependency waves, and prints `pi --agent <slug>` launch commands for offline teammates.
- **`@backend`** (`.agents/backend/AGENTS.md`) — Language-agnostic server/domain/persistence specialist.
- **`@frontend`** (`.agents/frontend/AGENTS.md`) — Language-agnostic client/UI/interaction specialist.

## Quick Start

Prerequisites: ensure the target repository has OpenSpec initialized (`openspec init`) and OpenSpec skills (`openspec-explore`, `openspec-apply-change`) available in your Pi environment.

Copy `.agents/` into any OpenSpec-enabled project (or run directly inside this folder to try it out):

```bash
cp -r .agents /path/to/your/project/
```

Launch each teammate in its own terminal from your project root (loading `pi-team` as a package so `/skill:team-member-creation` is also available, alongside `pi-messenger`):

```bash
# Terminal 1 — Customer interlocutor
pi -e /path/to/modules/team -e /path/to/modules/messenger/dist/index.js --agent lead

# Terminal 2 — Backend specialist
pi -e /path/to/modules/team -e /path/to/modules/messenger/dist/index.js --agent backend

# Terminal 3 — Frontend specialist
pi -e /path/to/modules/team -e /path/to/modules/messenger/dist/index.js --agent frontend
```

## 4-Stage Workflow in `@lead`

1. **`/skill:openspec-explore`** — Clarify requirements and constraints with the customer.
2. **`/skill:team-staffing`** — Audit the current roster (`Ready` / `Needs Upgrade` / `Missing Role`); if approved, run `/skill:team-member-creation` to add or upgrade teammates first.
3. **`/skill:team-propose`** — Generate one validated OpenSpec change per specialist (`proposal.md`, `specs/`, `design.md`, `tasks.md`).
4. **`/skill:team-dispatch`** — Open one `pi-messenger` thread per `(agent, change)` instructing each specialist to run `openspec-apply-change <change-id>` and track wave completion.
