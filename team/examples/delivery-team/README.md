> *Architected and directed by Human Intelligence, **implemented by AI**.*

# Delivery Team Example (`backend` + `frontend` orchestrated from classic `pi`)

Copy-ready `.agents/` starter library demonstrating the 4-stage customer delivery workflow powered by unified `pi-team` and OpenSpec from a single `pi` session (foreground `@main`, also reachable as `@lead`).

## Layout

- **Spawnable specialists** (`.agents/<slug>/AGENTS.md`):
  - **`@backend`** (`.agents/backend/AGENTS.md`) — Language-agnostic server/domain/persistence specialist (illustrates optional `metadata.thinking: high`).
  - **`@frontend`** (`.agents/frontend/AGENTS.md`) — Language-agnostic client/UI/interaction specialist.
- **Shared example skill** (`.agents/skills/`):
  - `/skill:team-propose` — Planning-only multi-change OpenSpec generator creating one validated change per required specialist with `Owner`, `Depends on`, and shared interface contracts.
- **Coordinator suite** (provided by `pi-team` inside the `lead` persona, not copied into this example; discovered only in `pi --lead` sessions):
  - `pi --lead` persona — Coordinator identity that runs the discover, staff, task, verify, and despawn loop.
  - `/skill:team-authoring` — Approval-gated roster authoring and upgrades.
  - `/skill:team-staffing` — Read-only roster audit producing Ready / Needs Upgrade / Missing Role.
  - `/skill:team-tasking` — Delegates one bounded task to one online specialist, then verifies completion.

## Quick Start

Prerequisites: ensure the target repository has OpenSpec initialized (`openspec init`) and OpenSpec skills (`openspec-explore`, `openspec-apply-change`) available in your Pi environment.

Copy `.agents/` into any OpenSpec-enabled project (or run directly inside this folder to try it out), then start a single classic `pi` session with `pi-team` loaded:

```bash
cp -r .agents /path/to/your/project/
pi -e /path/to/modules/team
```

`pi-team` reconciles its `lead` persona, including the coordinator skills, into the project's `./.agents/lead/` on the first trusted session; only `pi --lead` sessions discover them.

## 4-Stage Workflow in Classic `pi`

1. **`/skill:openspec-explore`** — Clarify requirements and constraints with the customer.
2. **`/skill:team-staffing`** — Audit `./.agents/` (`Ready` / `Needs Upgrade` / `Missing Role`); if approved, run `/skill:team-authoring` to add or upgrade specialists first.
3. **`/skill:team-propose`** — Generate one validated OpenSpec change per specialist (`proposal.md`, `specs/`, `design.md`, `tasks.md`).
4. **`/skill:team-tasking`** — Let `@lead` spawn `@backend` and `@frontend`, assign each specialist its `openspec-apply-change <change-id>` task, coordinate replies, and despawn workers once verified.
