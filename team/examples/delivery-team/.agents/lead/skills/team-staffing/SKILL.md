---
name: team-staffing
description: Read-only team staffing and capability audit for a customer request. Use after openspec-explore when deciding which existing project agents can fulfill the request, which existing agents need persona or skill upgrades, and which missing specialist roles should be added. Do NOT use to edit agent files directly (hand off approved roster changes to team-member-creation), generate OpenSpec proposals (use team-propose), or dispatch tasks (use team-dispatch).
---

# Team Staffing Audit (`team-staffing`)

Read-only analysis that maps a clarified customer request onto the project's current `./.agents/` roster and produces an actionable staffing report.

**Read-Only Boundary**: Never create, edit, or delete files inside `./.agents/` or project source directories during this skill. Route any approved agent creation or upgrade to `/skill:team-member-creation`.

---

## Workflow

1. **Confirm Request Scope**
   - Summarize the customer's goal, required domains (for example domain/service logic, client UI, testing/QA, release/ops, documentation), and any constraints gathered during `openspec-explore`.
   - If the request is still ambiguous on major scope, ask one focused clarifying question before auditing.

2. **Inspect the Current Team Roster**
   - Call `mcp__team__list_team()` to retrieve every valid teammate (`slug`, `name`, `role`, `skills`, `is_self`) and any `diagnostics` for invalid `AGENTS.md` files.
   - Call `mcp__team__get_agent_profile(slug)` on each relevant teammate to inspect their full `role` and `skills` summaries (`{ name, description }`).
   - Optionally call `mcp__messenger__list_agents()` when `pi-messenger` is available to note who is currently online vs. offline.

3. **Classify Every Needed Capability**
   - **Ready**: An existing `@<slug>` already owns the domain and has the required skills.
   - **Needs Upgrade**: An existing `@<slug>` owns the domain, but needs tighter `AGENTS.md` boundaries, a frontmatter fix flagged in `diagnostics`, or a new agent-specific skill.
   - **Missing Role**: No existing teammate covers this domain without creating excessive overlap; propose a new kebab-case `<slug>`, target `role` summary, and starter skills.

4. **Output the Staffing Report**
   Present a concise structured report with:
   - **Roster Health**: Any `diagnostics` reported by `mcp__team__list_team()`.
   - **Staffing Matrix**: Table of `Capability | Status (Ready / Needs Upgrade / Missing Role) | Agent (@slug) | Notes`.
   - **Recommended Next Step**:
     - If any **Needs Upgrade** or **Missing Role** items exist, ask the user whether to apply them via `/skill:team-member-creation` before proposing work.
     - If all needed roles are **Ready**, offer to proceed to `/skill:team-propose`.
