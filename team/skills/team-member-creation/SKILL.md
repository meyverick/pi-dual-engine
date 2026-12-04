---
name: team-member-creation
description: Interactive, approval-gated playbook for designing, auditing, creating, upgrading, splitting, consolidating, or retiring project-local AI team members under ./.agents/ and their skills for pi-team and pi-messenger. Use when adding a new agent persona, refining an agent's AGENTS.md frontmatter or role description, fixing pi-team validation diagnostics, organizing agent-specific vs shared skills, or resolving role overlap between teammates. Do NOT use for editing global system rulebooks, workspace root ./AGENTS.md, system-wide skills, or general application coding unrelated to project agent personas.
---

# Team Member Creation (`team-member-creation`)

Structured playbook for governing project-local multi-agent teams built on `pi-team` (`./.agents/<slug>/`) and `pi-messenger` (live inter-agent presence and threaded collaboration).

---

## 1. Stacked Five-Tier Team Topology

`pi-team` stacks instructions additively at session start and strips YAML frontmatter from `./.agents/<slug>/AGENTS.md` before injecting its body. Target **only** the three team-owned tiers below:

| Tier | Canonical Path | Ownership & Mutability | Content Contract |
| ----- | ----- | ----- | ----- |
| `Global Rulebook` | Host global `AGENTS.md` | **Read-only** (out of scope) | Universal personal/system invariants; inspect only to avoid duplication. |
| `Workspace Rulebook` | `./AGENTS.md` | **Read-only** (out of scope) | Project-wide architecture, build/test commands, and repo invariants; never duplicate inside agent personas. |
| `Shared Team Skills` | `./.agents/skills/<skill>/` | **Mutable** (`PROMOTE SKILL` only) | On-demand workflows genuinely shared by `>= 2` teammates. |
| `Agent Persona` | `./.agents/<slug>/AGENTS.md` | **Mutable** (primary target) | Strict YAML frontmatter (`name`, `description` as MCP `role`) + lean role-specific boundaries and collaboration contract. |
| `Agent-Only Skills` | `./.agents/<slug>/skills/<skill>/` | **Mutable** (primary target) | On-demand procedures owned exclusively by `<slug>` (`SKILL.md` with valid `name` + `description`). |

* **Workspace Root Pinning**: `./` strictly denotes the active repository root; never create `.agents/` inside nested subdirectories.
* **Mutual Exclusion**: Changes belonging in global rulebooks, global skills, or workspace root `./AGENTS.md` are out of scope for `team-member-creation`—report the boundary and route them outside this skill.

---

## 2. Non-Negotiable Governance Gates

| Gate | Enforcement Rule |
| ----- | ----- |
| `Interactive Approval` | Always run Phase 1 (Audit) and present a concise change plan (target slugs, operation, role boundaries, files to create/edit/remove) before writing any file. Wait for explicit user approval unless the user already approved the exact scope in the current request. |
| `Direct Roster Ownership` | Every project persona and agent skill under `./.agents/<slug>/` is directly inspectable and editable upon explicit user approval, with no marker or sidecar ownership files required. |
| `Surgical Edits Only` | Re-read every existing `./.agents/<slug>/AGENTS.md` or `SKILL.md` immediately before editing and apply minimal `SEARCH/REPLACE` deltas; never blind-overwrite existing refinements. |
| `Strict Frontmatter Contract` | Every `./.agents/<slug>/AGENTS.md` MUST pass `pi-team`'s strict YAML frontmatter validator (`name` and `description` required; no XML tags) or `pi --agent <slug>`, `/agent <slug>`, and `get_agent_profile(slug)` will reject it. |
| `Portability & Sanitization` | Never bake OS-specific shell assumptions, absolute host paths, usernames, client-specific home directories, secrets, tokens, or PII into any agent persona or skill. |

---

## 3. Agent `AGENTS.md` Admission Filter & Sizing

Because `pi-team` stacks `./.agents/<slug>/AGENTS.md` *after* the global rulebook and workspace `./AGENTS.md`, a directive belongs in `./.agents/<slug>/AGENTS.md` **only if it passes all four gates**:

1. **Role-Specific Delta**: Applies specifically to `<slug>`'s domain, ownership boundaries, or handoff protocol—never repeat rules already stated in global `AGENTS.md` or workspace `./AGENTS.md`.
2. **Always-On for This Persona**: Needed on virtually every turn `<slug>` runs; move situational multi-step procedures, checklists, and templates into `./.agents/<slug>/skills/<skill>/SKILL.md`.
3. **Observable & Actionable**: Expressible as concrete owned paths/domains, non-goals, escalation triggers, or verification criteria—reject vague platitudes (*"be thorough"*, *"write good code"*).
4. **Compact Budget**: Target `<= 150` physical lines (hard ceiling `<= 200` lines). Exceeding `200` lines triggers a `SPLIT AGENT` operation.

---

## 4. Four-Phase Team Authoring Workflow

### Phase 1: Pre-Flight Roster Audit

1. **Inspect Live Roster & Diagnostics**: Call `mcp__team__list_team()` to collect every valid agent (`slug`, `name`, `role`, `skills`, `is_self`) and any `diagnostics` for invalid `AGENTS.md` files.
2. **Inspect Candidate Profiles**: Call `mcp__team__get_agent_profile(slug)` on relevant existing teammates to inspect their `role` and `skills` summaries (`{ name, description }`) without reading private bodies unnecessarily.
3. **Check Live Presence (Optional)**: When `pi-messenger` is available, call `mcp__messenger__list_agents()` to see which handles are currently online or offline so renames or retirements do not disrupt active sessions.
4. **Check Baseline Rulebooks**: Skim workspace `./AGENTS.md` (if present) and `./.agents/skills/` headers to prevent duplicating project-wide rules or already-shared skills.
5. **Measure Overlap**: Estimate role overlap (`domain + owned files + lifecycle`) against existing teammates to pick the right operation in Phase 2.

### Phase 2: Deterministic Operation Selection

| Operation | Qualification Criteria | Action |
| ----- | ----- | ----- |
| `NO-OP` | An existing teammate already covers the capability and role cleanly. | Propose zero file writes; explain which `@<slug>` owns the work. |
| `CREATE AGENT` | Distinct domain/lifecycle (`< 60%` overlap with every existing teammate). | Mint `./.agents/<slug>/AGENTS.md` (strict frontmatter + lean body) and starter `./.agents/<slug>/skills/` only if needed. |
| `UPGRADE AGENT` | Existing teammate owns the domain (`>= 60%` overlap) or `list_team()` flagged invalid frontmatter. | Re-read `./.agents/<slug>/AGENTS.md`; apply surgical `SEARCH/REPLACE` to fix frontmatter, tighten role boundaries, or add/upgrade an agent skill. |
| `SPLIT AGENT` | Persona `AGENTS.md` exceeds `200` lines or mixes distinct domains/lifecycles. | Execute **Vertical Split** (extract procedures to `./.agents/<slug>/skills/`) or **Horizontal Split** (carve out a sibling `./.agents/<slug-b>/` with mutually exclusive `description` boundaries). |
| `PROMOTE SKILL` | Same workflow is needed by `>= 2` teammates. | Move or create the skill under shared `./.agents/skills/<skill>/` and remove duplicates from individual agent `skills/` folders. |
| `RETIRE / CONSOLIDATE` | Two teammates heavily overlap or a role is obsolete. | Merge unique boundaries into the surviving `@<slug>`, update peer references, and remove the retired `./.agents/<slug>/` directory. |

### Phase 3: Approval & Surgical Mutation

1. Present the proposed operation, target paths, exact frontmatter (`name` + `description`), and role boundaries to the user and obtain explicit approval.
2. Execute minimal, clean writes:
   * Match directory `<slug>` to frontmatter `name` (lowercase kebab-case `a-z`, `0-9`, single interior `-`, `<= 64` chars).
   * Craft `description` as a peer-routing contract (positive ownership + negative delegation boundaries) because teammates see *only* `description` + skill summaries via `mcp__team__*` and never the `AGENTS.md` body.
   * Encode concise `pi-team` and `pi-messenger` collaboration norms in the persona body.

### Phase 4: Post-Mutation Verification Gate

Verify **every** check before completing:

1. **MCP Roster & Diagnostics Check**: Call `mcp__team__list_team()` and confirm every created/updated `<slug>` appears in `agents` with **zero** `diagnostics` entries for touched slugs.
2. **MCP Profile Exposure Check**: Call `mcp__team__get_agent_profile(slug)` for each created/updated agent and confirm `name`, `role`, and `skills` summaries render cleanly and unambiguously (no body leakage).
3. **Manual Fallback (When `team` MCP Is Unavailable)**: Confirm YAML frontmatter opens with `---\n` and closes with `\n---`, `name` matches `/^[a-z0-9-]+$/` (`<= 64` chars, no leading/trailing/`--`, no XML tags), `description` is non-empty (`<= 1,024` chars, no XML tags), every skill has `description`, and body stays `<= 200` lines.
4. **Traceability**: Report each mutated path and operation (`CREATED`, `UPGRADED`, `SPLIT`, `PROMOTED`, `RETIRED`) plus the exact `pi --agent <slug>` launch command for each created, upgraded, or split agent.

---

## 5. Progressive-Disclosure Reference Index

Load bundled reference docs on demand using bare skill-relative paths when deeper guidance is needed:

* Read `references/agent-blueprint.md` when verifying the exact `AGENTS.md` frontmatter schema, drafting a new persona from the lean template, reviewing Pass/Reject admission examples, or executing a vertical/horizontal split.
* Read `references/messenger-coordination.md` when crafting peer-routing `description` strings, resolving overlap between sibling roles, or embedding `pi-team` and `pi-messenger` thread/handoff norms.

---

## 6. Gotchas & Failure Modes

* **Missing or Invalid Frontmatter Breaks Startup**: *Symptom*: `pi --agent <slug>` exits with code `1` or `list_team()` skips the agent with a diagnostic warning. *Remedy*: Verify both `name` and `description` exist, satisfy character/length limits, and contain zero XML tags (even angle-bracket placeholders like `<role>`).
* **Invisible Private Body Causes Misrouted Messages**: *Symptom*: Teammates message the wrong agent because ownership rules were placed only in the `AGENTS.md` body. *Remedy*: Put primary ownership and explicit `"Do NOT send ..."` boundaries directly inside frontmatter `description`.
* **Duplicate Workspace Rules Bloat Context**: *Symptom*: Agent `AGENTS.md` copies build/test commands or repo conventions already in `./AGENTS.md`. *Remedy*: Delete duplicates; `pi-team` always stacks workspace `./AGENTS.md` before the agent body.
* **Descriptionless Agent Skills Vanish from MCP**: *Symptom*: A file under `./.agents/<slug>/skills/` does not appear in `list_team()` or `get_agent_profile()`. *Remedy*: Ensure every `SKILL.md` (or top-level `*.md`) has YAML frontmatter with a non-empty `description`.
