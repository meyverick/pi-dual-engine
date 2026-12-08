---
name: team-staffing
description: Read-only specialist staffing and capability audit for a clarified request. Use when deciding which ./.agents/ specialists can fulfill the request, which need persona, metadata, or skill upgrades, and which missing specialist roles should be added. Do NOT use to edit agent files directly (hand off approved roster changes to team-authoring), plan or specify the work itself, or spawn/message specialists (use team-tasking).
---

# Team Staffing Audit (`team-staffing`)

Read-only analysis run by the lead that maps a clarified customer request onto the project's current `./.agents/` specialist library and produces an actionable staffing report.

**Read-Only Boundary**: Never create, edit, or delete files inside `./.agents/` or project source directories during this skill. Route any approved specialist creation or upgrade to `/skill:team-authoring`.

---

## Workflow

1. **Confirm Request Scope**
   - Summarize the customer's goal, required domains (for example domain/service logic, client UI, testing/QA, release/ops, documentation), and constraints gathered while clarifying the request.
   - If major scope remains ambiguous, ask one focused clarifying question before auditing.

2. **Inspect the Specialist Library**
   - Call `mcp__team__list_agents()` to retrieve the foreground session plus every valid `./.agents/<slug>/` specialist (`slug`, `name`, `role`, `skills`, `metadata`, `status`, `activity`, `is_self`) and any `diagnostics` for invalid `AGENTS.md` files.
   - Call `mcp__team__get_agent_profile(slug)` on each candidate specialist to inspect their full `role`, optional `metadata` (`model`, `thinking`), and `skills` summaries (`{ name, description }`).

3. **Classify Every Needed Capability**
   - **Ready**: An existing `@<slug>` already owns the domain and has suitable metadata and skills.
   - **Needs Upgrade**: An existing `@<slug>` owns the domain, but needs tighter `AGENTS.md` boundaries, updated `metadata.{model,thinking}`, a frontmatter fix flagged in `diagnostics`, or a new agent-specific skill.
   - **Missing Role**: No existing specialist covers this domain without creating excessive overlap; propose a new kebab-case `<slug>`, target `role` summary, optional `metadata`, and starter skills.
   - **Foreground personas are not spawnable capacity**: A persona annotated with `launch: foreground` (such as `lead`) is never counted as a specialist that can be spawned and tasked. Start it with its foreground launcher instead (`pi --lead` for `lead`).

4. **Output the Staffing Report**
   Present a concise structured report with:
   - **Roster Health**: Any `diagnostics` reported by `mcp__team__list_agents()`.
   - **Staffing Matrix**: Table of `Capability | Status (Ready / Needs Upgrade / Missing Role) | Specialist (@slug) | Notes`.
   - **Recommended Next Step**:
     - If any **Needs Upgrade** or **Missing Role** items exist, ask the user whether to apply them via `/skill:team-authoring` before proposing work.
     - If all needed roles are **Ready**, say so and proceed to delegation with `/skill:team-tasking` once the work is specified.

---

## Gotchas

- **Stale diagnostics after a fix**: `list_agents()` can keep reporting a slug you just repaired until the next scan. *Remedy*: re-run the audit after saving; do not repair the same frontmatter twice.
- **Duplicate skill names across agents**: two specialists may each own `db-migrate`; summaries are per agent. *Remedy*: qualify every skill with its owner (`@backend:db-migrate`) in the report.
- **`not_spawned` mistaken for missing**: `status: "not_spawned"` means the persona exists but no worker is running. *Remedy*: classify by `role` and `skills`, not live status; spawn only when work is dispatched.
- **Skill omitted without a `description`**: a `SKILL.md` with no frontmatter description never appears in `get_agent_profile()`. *Remedy*: report it as a **Needs Upgrade** item to fix under `team-authoring`.
