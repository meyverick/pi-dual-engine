---
name: team-apply
description: Autonomously deliver an already-planned OpenSpec change unattended through @lead by orchestrating team-staffing, conditional non-destructive team-authoring, wave-based team-tasking, and a bounded openspec-verify-change fix loop until zero findings remain. Use when an OpenSpec change has planning artifacts ready to apply across specialist agents. Do NOT use for brainstorming or planning new changes, archiving changes, pushing git history, or standalone non-OpenSpec tasking (use team-tasking).
---

# Unattended OpenSpec Team Delivery (`team-apply`)

Orchestrates an already-planned OpenSpec change end to end without routine user pauses: preflight the change, audit and conditionally update specialist capacity, apply tasks in dependency waves through specialists, loop verification and targeted fixes until clean, despawn workers, and report results ready for archive.

---

## Autonomy and Escalation Contract

Invoking `team-apply` authorizes `@lead` to run unattended across staffing, non-destructive authoring (`CREATE AGENT`, `UPGRADE AGENT`, `SPLIT AGENT`, `PROMOTE SKILL`), worker lifecycle (`mcp__team__spawn_agent` / `mcp__team__despawn_agent`), wave delegation (`team-tasking`), lead-only `tasks.md` tracking, up to **10** verify-fix rounds, and lead-only explicit-path local commits at verified milestones (Phases 3 and 6).

**Hard-Stop Escalations (pause and ask the user immediately):**
- OpenSpec root is missing (`root: null`), a declared store cannot be resolved, change selection is ambiguous, `openspec validate` fails, `openspec instructions apply` reports `state: "blocked"` or `missingArtifacts`, or `lifecycleError` is present.
- Roster work requires a destructive `RETIRE / CONSOLIDATE` operation or conflicts with a package-managed folder carrying `.pi-team-managed.json`.
- Implementation or verification reveals a spec/design contradiction, missing requirement, or scope expansion—never silently drop, narrow, or defer specified behavior.
- A specialist exits unexpectedly, stays `idle` without replying, hits the autonomous wakeup cap, repeats identical unresolved findings with no progress across consecutive verify rounds, or still has findings after **10** verify-fix rounds.

**Strict Non-Goals:** Never run `openspec archive` or `git push` during `team-apply`. Only `@lead` may run `git commit` locally at verified milestones (never spawned specialists, never `git add -A` or `git add .`, never `--no-verify` or `--amend`, and never on escalation). Never implement product code directly as `@lead` beyond trivial coordination edits (such as ticking verified checkboxes in `tasks.md`).

---

## Phase 1: OpenSpec Preflight and Context Loading

1. **Store Selection**: If the user named a registered OpenSpec store, run `openspec store list --json` to resolve `<id>` and append `--store "<id>"` to every subsequent OpenSpec CLI command that accepts it.
2. **Project Root Check**: Run `openspec list --json` (with `--store "<id>"` if selected) and inspect `root`.
   - If `root` is `null` (or a declared store error occurs), stop before writing anything and report the error or setup options without running `openspec init` or creating `openspec/` files.
3. **Select Change**: Use the supplied `<change-id>`, infer from conversation context, or auto-select when exactly one active change exists. If missing or ambiguous, list active changes and stop to ask the user. Announce `Using change: <name>`.
4. **Validate and Inspect Apply State**:
   - Run `openspec status --change "<name>" --json`.
   - Run `openspec validate "<name>"`. If validation reports errors, stop and report them.
   - Run `openspec instructions apply --change "<name>" --json` and retain its `contextFiles`, `tasks`, `progress`, `state`, `context`, `operationGuidance`, `lifecycle`, and `lifecycleError`.
   - If `state` is `"blocked"`, `missingArtifacts` is non-empty, or `lifecycleError` is present, stop and report the exact blocker without mutating any files.
5. **Load Artifacts**: Read every file listed in `contextFiles` (`proposal.md`, delta `specs/`, `design.md`, `tasks.md`, or schema equivalents). Treat `context` as required project input and `operationGuidance` as advisory without copying either verbatim into code or planning artifacts and without letting them override CLI-controlled state.

---

## Phase 2: Staffing Audit (`team-staffing`)

1. Run `team-staffing` against the change artifacts: call `mcp__team__list_agents()`, inspect candidates via `mcp__team__get_agent_profile({ slug })`, and inspect shared `./.agents/skills/`.
2. Classify every domain needed by the change as `Ready`, `Needs Upgrade` (user-owned folders only; never package-managed `.pi-team-managed.json` folders), or durable `Missing Role` (reject task-shaped personas; never count foreground `launch: foreground` `@lead` as spawnable capacity).
3. Record a concise staffing summary in the transcript. Because `team-apply` explicitly authorizes unattended non-destructive roster updates:
   - If all needed roles are `Ready`, proceed directly to Phase 4.
   - If user-owned `Needs Upgrade` or durable `Missing Role` items exist, hand off directly to Phase 3 without pausing.

---

## Phase 3: Conditional Unattended Authoring (`team-authoring`)

1. Invoke `team-authoring` with explicit unattended authorization for non-destructive operations (`CREATE AGENT`, `UPGRADE AGENT`, `SPLIT AGENT`, `PROMOTE SKILL`).
2. Follow every `team-authoring` phase and gate: run Phase 1 audit, log the concise change plan before editing, obey `Durable Role`, `Managed Folders Read-Only`, `Surgical Edits Only`, `Strict Frontmatter Contract`, and `Portability & Sanitization`, and complete Phase 4 verification (`mcp__team__list_agents()` zero diagnostics and `mcp__team__get_agent_profile({ slug })`).
3. If `RETIRE / CONSOLIDATE` or a managed-folder conflict is encountered, stop and wait for explicit user approval.
4. If any updated specialist currently has `status: "online"`, restart it (`mcp__team__despawn_agent({ handle })` followed by `mcp__team__spawn_agent({ slug })`) so the worker loads the updated persona and skills.
5. **Local Roster Commit (Git Repos Only)**: If inside a git repository and Phase 3 created or updated `./.agents/` files, inspect `git status`, stage ONLY the explicit `./.agents/` paths touched in Phase 3 (never `git add -A`, `git add .`, `--no-verify`, or `--amend`), and create a dedicated local roster commit before Phase 4 waves begin so feature diffs remain free of roster noise. Skip cleanly if not inside a git repository.

---

## Phase 4: Wave-Based Apply (`openspec-apply-change` via `team-tasking`)

If the Phase 1 apply instructions already reported `state: "all_done"`, skip directly to Phase 5 (retaining any `lifecycle.completed` from Phase 1 for Phase 6).

1. **Lifecycle Before**: If `lifecycle.before` was present in the Phase 1 apply instructions, handle it once before any edits following `lifecycle.handling`.
2. **Plan Dependency Waves**: Partition all pending tasks across owning specialists in dependency order. Batch contiguous, related tasks for the same specialist within a wave into one cohesive bounded brief rather than messaging one checkbox at a time.
3. **Spawn Needed Specialists**: Call `mcp__team__spawn_agent({ slug })` once for each specialist needed by the upcoming wave (skip those already `online`). Leave specialists running after each wave so warm context carries into downstream waves and Phase 5 verification.
4. **Delegate Each Wave via `team-tasking`**:
   - Dispatch all unblocked parallel tasks in the current wave using `team-tasking` before ending your turn; hold dependent downstream waves until upstream deliverables pass lead verification.
   - Each brief MUST include:
     - Concrete goal, acceptance criteria, and exact paths to the change artifacts (`proposal.md`, delta `specs/`, `design.md`)
     - The assigned task descriptions and explicit allowed/forbidden paths
     - Required verification checks to run before reporting back
     - Explicit prohibitions: do NOT edit `tasks.md` (or other OpenSpec tracking files), run `openspec archive`, commit, or push
   - End your turn after dispatching the wave (never poll or sleep) and await the automatic `[team]` wakeup nudge.
5. **Handle Replies, Verify, and Tick Tasks**:
   - Read replies with `mcp__team__read_messages({ conversation })`, following `has_more` and `next_after_id` pagination.
   - Answer clarifying questions autonomously when the change artifacts clearly settle them; hard-stop and escalate if a question exposes a genuine spec/design ambiguity or contradiction.
   - Independently re-run workspace checks and inspect the diff against task scope and spec requirements (use `mcp__team__get_action_log({ agent })` if you need to audit what the worker executed).
   - If `team-tasking` exhausts its internal fix round and returns a second-pass verification failure, inspect whether the cause is a clear implementation gap (re-brief once or carry into Phase 5) versus a hard blocker, crash, or stall (escalate immediately).
   - **Lead-Exclusive Checkbox Ownership**: Only after independent checks and diff review pass, confirm each completed task's exact `sourcePath` and `line` still matches its description, update `- [ ]` to `- [x]`, and rerun `openspec instructions apply --change "<name>" --json` (ignoring `lifecycle` and `lifecycleError` on reruns) to verify progress. Repeat waves until `state: "all_done"`.

---

## Phase 5: Bounded Verify-Fix Loop (`openspec-verify-change`, Max 10 Rounds)

Initialize `round = 0` and track the set of unresolved findings from each pass to detect stagnation.

1. **Verify as `@lead`**: Run `openspec-verify-change` for `<name>` (read-only audit across Completeness, Correctness, and Coherence) AND run the project's workspace checks (tests, lint, typecheck, build) against the full change diff.
2. **Check Clean Exit Criteria**: Break the loop as **clean** ONLY when ALL conditions hold:
   - `CRITICAL == 0`, `WARNING == 0`, and `SUGGESTION == 0`
   - Zero applicable checks are `Not verified` (checks marked `Not applicable` for intentionally skipped or schema-omitted artifacts remain clean)
   - Tracked tasks report `state: "all_done"`
   - Workspace checks pass cleanly with no out-of-scope edits
3. **Enforce Hard Bounds and Stagnation Guard**:
   - If any finding exposes a spec/design contradiction or requires altering planned scope, break and escalate to the user.
   - If `round >= 10`, break and escalate with the remaining verification report.
   - If consecutive rounds repeat the exact same unresolved finding(s) with no measurable convergence, break and escalate rather than oscillating.
4. **Delegate Targeted Fix Round**:
   - Increment `round` (`1..10`).
   - Group all remaining `CRITICAL`, `WARNING`, `SUGGESTION`, and failing workspace-check findings by owning specialist.
   - Delegate one concrete fix brief per affected specialist via `team-tasking` (citing exact `file:line` references, spec/design clauses, and failing check output), reusing warm online workers and their existing conversations when applicable (spawning a specialist only if not yet online).
   - End your turn to await `[team]` wakeups, independently verify the updated diff and workspace checks, update `tasks.md` if any task was re-opened or newly completed, and loop back to Step 1.

---

## Phase 6: Clean Teardown and Final Report

1. **On Clean Completion**:
   - If `lifecycle.completed` was present in the Phase 1 apply instructions, handle it once following `lifecycle.handling`.
   - **Local Change Commit (Git Repos Only)**: If inside a git repository, inspect `git status`, stage ONLY the explicit paths belonging to the verified change (implementation, tests, docs, `tasks.md`—never `git add -A`, `git add .`, `--no-verify`, or `--amend`), and create a local commit. Skip cleanly outside a git repository. If a pre-commit hook fails, either delegate a bounded fix (within the Phase 5 budget) or escalate with the working tree uncommitted.
   - Despawn every online worker via `mcp__team__despawn_agent({ handle })`.
   - Output a structured final summary containing:
     - Change name and schema
     - Staffing audit outcome and any specialists created or upgraded via `team-authoring`
     - Waves completed and task progress (`N/N` `all_done`)
     - Verify-fix rounds executed (`round/10`) and final clean scorecard (`0 CRITICAL`, `0 WARNING`, `0 SUGGESTION`, workspace checks passing)
     - Local commit hash(es) created in Phases 3 and 6 (or note if skipped outside a git repository)
     - Confirmation that all workers were despawned, neither `openspec archive` nor `git push` was run, and the change is ready for user review and archive
2. **On Escalation or Hard-Stop**:
   - Inspect `mcp__team__get_action_log({ agent })` for any anomalous worker as needed.
   - Despawn online workers cleanly via `mcp__team__despawn_agent({ handle })` so no idle workers remain.
   - Do NOT handle `lifecycle.completed` and do NOT commit incomplete feature work (leave the working tree inspectable so the user can fix or discard it).
   - Report completed progress, exact blocking reason or remaining verification findings, any already-committed Phase 3 roster hash, and concrete next-step options to the user.

---

## Gotchas

- **Autonomous wakeup cap (`PI_TEAM_MAX_AUTO_TURNS`, default 40)**: Every specialist reply consumes one lead wakeup. Batch contiguous tasks per specialist wave rather than messaging one checkbox at a time; if an unusually large change reaches the cap, inform the user that sending a prompt resets the counter (or raising `PI_TEAM_MAX_AUTO_TURNS` adds headroom).
- **Parallel `tasks.md` races**: Allowing specialists to tick checkboxes causes write collisions and premature checkoffs before lead verification. Keep `tasks.md` edits exclusively on `@lead`.
- **Cosmetic ping-pong under `SUGGESTION == 0`**: Re-verifying stylistic suggestions without checking convergence can oscillate indefinitely. Compare findings round-over-round and trigger the stagnation guard if identical findings repeat without progress.
- **Stale online workers after Phase 3 authoring**: Updating a running specialist's `AGENTS.md` or `skills/` does not reload its live session. Always despawn and respawn any modified online worker before Phase 4.
- **Pre-existing dirty edits and commit hooks**: Always check `git status` and stage only explicit paths belonging to Phase 3 or the applied change so unrelated dirty worktree edits stay untouched. If unrelated user edits overlap the same files or a pre-commit hook cannot be cleanly satisfied without bypassing hooks, stop without `--no-verify` and escalate with the uncommitted diff intact.
- **Session ephemerality on resume**: Spawned workers, conversations, and the action log live in memory only. On a resumed session, call `mcp__team__list_agents()` first and check current OpenSpec progress before re-spawning only the specialists needed for remaining work.
