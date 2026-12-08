---
name: team-tasking
description: Delegate exactly one validated OpenSpec change to exactly one online specialist through the unified team MCP server, then verify completion. Use when a change is validated and its owner specialist is already spawned. Do NOT use to spawn or despawn specialists (the lead owns lifecycle), sequence dependency waves, dispatch multiple changes, author personas (use team-authoring), or audit staffing gaps (use team-staffing).
---

# Team Tasking (`team-tasking`)

Applies one validated OpenSpec change through one specialist conversation, run by the lead.

**Boundary**: The lead owns specialist lifecycle. This skill assumes the specialist is already online, handles exactly one change, and never sequences dependency waves.

---

## Workflow

1. **Validate the Change**
   - Run `openspec validate "<change-id>"` and stop if it reports errors.
   - Run `openspec status --change "<change-id>" --json` and confirm the change exists.
   - Run `openspec instructions apply --change "<change-id>" --json` and confirm tasks are pending. If none remain, report completion and stop.

2. **Confirm the Specialist**
   - Call `mcp__team__list_agents()` and find `@<slug>`.
   - If it is missing or invalid, stop and report the diagnostics.
   - If `status` is not `online`, stop and report that the lead must spawn it first.
   - Call `mcp__team__get_agent_profile({ slug: "<slug>" })` to confirm the role and skills fit the change.

3. **Send One Task Conversation**
   - Call `mcp__team__send_message({ to: ["<slug>"], topic: "apply-<change-id>", body: "..." })` with:
     - Exact workflow to execute: `openspec-apply-change <change-id>`
     - The change's scope plus any shared contract or online peer handles
     - Scope boundaries: the paths the specialist may touch, and the actions it must not take (commit, push, archive, or any check the lead reserves for itself)
     - Verification expectation: run the workspace checks before marking tasks complete
     - Reporting expectation: reply in `#apply-<change-id>` and keep every message in that one conversation, with a completion summary, verification results, or blockers

4. **Verify the Result**
   - When the reply arrives, call `mcp__team__read_messages({ conversation: "apply-<change-id>" })`.
   - Re-run `openspec instructions apply --change "<change-id>" --json` and confirm all tasks are complete.
   - Re-run the workspace checks yourself and review the diff against the change's scope; the specialist's report is not proof.
   - If tasks remain or blockers were reported, relay them to the user; do not silently retry.
   - Once every task is complete, stop. `openspec-verify-change` is a separate pre-archive workflow for the lead; this skill never starts it.
   - Report the outcome and leave the specialist running. The lead despawns it once it has no further work.

---

## Gotchas

- Messaging a `not_spawned` specialist fails fast; spawn it first.
- Never open a second conversation for the same change; continue `apply-<change-id>`.
- No empty acknowledgments: reply only with a decision, blocker, or completion.
- A silent worker is not a finished worker. Check its `activity` with `mcp__team__list_agents()` and read the conversation; if it is still `working`, wait, and if it is stuck or idle without a reply, relay that to the user and leave the despawn decision to the lead. Never resend the task.
