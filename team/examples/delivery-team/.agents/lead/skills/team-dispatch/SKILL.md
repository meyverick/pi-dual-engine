---
name: team-dispatch
description: Delegate validated OpenSpec changes to specialist teammates over pi-messenger by opening one thread per agent/change instructing each teammate to run openspec-apply-change. Use after team-propose when changes are validated and ready for implementation. Do NOT use to create proposals (use team-propose), audit team gaps (use team-staffing), or edit application code directly.
---

# Team Execution Dispatch (`team-dispatch`)

Delegates validated OpenSpec changes to specialist teammates using `pi-messenger` (one dedicated thread per `(agent, change)` pair), respecting dependency waves and reporting offline teammates clearly.

---

## Workflow

1. **Validate Target Changes & Live Presence**
   - Confirm each target `<change-id>` exists and has pending tasks via `openspec status --change "<change-id>" --json` and `openspec instructions apply --change "<change-id>" --json`.
   - Call `mcp__team__list_team()` to verify every target `@<slug>` is a valid project agent.
   - Call `mcp__messenger__list_agents()` to check which target specialists are currently **online** vs. **offline**.

2. **Group Changes into Dependency Waves**
   - **Wave 1 (Unblocked)**: Changes with `Depends on: none` (or whose upstream changes are already complete).
   - **Follow-up Waves (Blocked)**: Changes waiting on an upstream `<change-id>` to finish first.
   - Dispatch **Wave 1** immediately; hold follow-up waves until upstream specialists confirm completion (or ask the user if they want all waves queued upfront with explicit wait instructions).

3. **Open One `pi-messenger` Thread Per Agent/Change**
   For each change being dispatched to `@<slug>`, call:
   - `mcp__messenger__create_thread({ topic: "apply-<change-id>", participants: ["<slug>"], body: "..." })`
   Include in `body`:
   - Exact command/workflow to execute: `openspec-apply-change <change-id>`
   - Shared contract highlights or upstream change references to preserve
   - Verification expectation (run workspace checks before marking tasks complete)
   - Reporting expectation: reply in this thread with a completion summary and verification results (or blockers); `@lead` will call `mcp__messenger__resolve_thread({ thread })` once verified

4. **Report Dispatch Status & Offline Launch Commands**
   - Output a summary table: `Change ID | Owner | Presence | Thread | Wave Status`.
   - For every **offline** specialist whose thread was queued, print the exact command to launch them:
     `pi --agent <slug>`
   - Monitor incoming `pi-messenger` replies with `mcp__messenger__list_threads()` / `mcp__messenger__read_thread({ thread })`, call `mcp__messenger__resolve_thread({ thread })` once each specialist's work is verified, and dispatch the next wave.
