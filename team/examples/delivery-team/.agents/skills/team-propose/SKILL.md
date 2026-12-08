---
name: team-propose
description: Generate coordinated OpenSpec change proposals, one per required specialist agent, from a classic Pi session. Use after team-staffing when the ./.agents/ library is ready and you need validated OpenSpec planning artifacts (proposal, specs, design, tasks) per specialist before spawning and dispatching work. Do NOT use to edit application source code, mutate ./.agents/ personas (use team-authoring), or spawn/message specialists (use team-tasking).
---

# Coordinated Multi-Change Proposals (`team-propose`)

Creates one validated OpenSpec change per specialist needed to deliver a customer request, keeping shared contracts and cross-agent dependencies explicit.

**Planning Boundary**: Create OpenSpec planning artifacts only. Never edit application source code or start implementation during `team-propose`. After validating all changes, stop and present the summary ready for `/skill:team-tasking`.

---

## Workflow

1. **Verify OpenSpec Root & Specialist Library**
   - Run `openspec list --json` and confirm `root` is non-null. If `root` is null, stop and ask the user whether to initialize OpenSpec (`openspec init`) before creating any files.
   - Call `mcp__team__list_agents()` to confirm every target specialist `@<slug>` exists in `./.agents/` and has zero `diagnostics`.

2. **Decompose Work by Specialist**
   - Map the customer request into one kebab-case change per specialist (for example `<feature>-backend`, `<feature>-frontend`).
   - Identify dependencies (for example `<feature>-frontend` depends on `<feature>-backend` if shared interface contracts or endpoints must land first).
   - Define the **Shared Interface Contract** (payload shapes, routes, events, or file boundaries) up front so every specialist's spec agrees verbatim.

3. **Scaffold & Author Each Change in Dependency Order**
   For each planned change `<change-id>`:
   1. Run `openspec new change "<change-id>"` (never create change directories manually).
   2. Run `openspec status --change "<change-id>" --json` and follow `openspec instructions <artifact-id> --change "<change-id>" --json` in dependency order (`proposal`, `specs`, `design`, `tasks`).
   3. In `proposal.md`, explicitly state:
      - **Owner**: `@<slug>`
      - **Depends on**: upstream `<change-id>` list (or `none`)
      - **Shared Contract**: summary of cross-agent interfaces owned or consumed
   4. Write `specs/<capability>/spec.md` (keeping each requirement concise and testable), `design.md`, and `tasks.md` (small, verifiable checkboxes scoped strictly to `@<slug>`'s owned files).
   5. Run `openspec validate "<change-id>"` and resolve any errors or warnings before moving to the next change.

4. **Present the Delivery Plan**
   - Output a summary table: `Change ID | Owner | Depends On | Validation Status`.
   - Remind the user that no application code has been modified and that `/skill:team-tasking` is ready whenever they want `@lead` to spawn the specialists and assign the changes.
