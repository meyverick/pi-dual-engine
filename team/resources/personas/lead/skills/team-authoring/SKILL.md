---
name: team-authoring
description: Interactive, approval-gated playbook for designing, auditing, creating, upgrading, splitting, consolidating, or retiring project-local specialist agents under ./.agents/ and their skills for pi-team. Use when adding a specialist persona, setting model and thinking metadata, refining role descriptions, fixing validation diagnostics, or resolving role overlap. Do NOT use for global rulebooks, the workspace root ./AGENTS.md, system-wide skills, or general application coding unrelated to project personas.
---

# Team Authoring (`team-authoring`)

Structured playbook for governing project-local specialist agent libraries built on `pi-team` (`./.agents/<slug>/` catalog, lead-session worker spawning, and lean async inter-agent messaging).

---

## 1. Stacked Five-Tier Team Topology

When `pi-team` spawns a specialist worker, it stacks instructions additively and strips YAML frontmatter from `./.agents/<slug>/AGENTS.md` before injecting its body. Target **only** the three team-owned tiers below:

| Tier | Canonical Path | Ownership & Mutability | Content Contract |
| ----- | ----- | ----- | ----- |
| `Global Rulebook` | Host global `AGENTS.md` | **Read-only** (out of scope) | Universal personal/system invariants; inspect only to avoid duplication. |
| `Workspace Rulebook` | `./AGENTS.md` | **Read-only** (out of scope) | Project-wide architecture, build/test commands, and repo invariants; never duplicate inside agent personas. |
| `Shared Team Skills` | `./.agents/skills/<skill>/` | **Mutable** (`PROMOTE SKILL` / custom workflows) | On-demand workflows shared by the lead and/or `>= 2` specialists. |
| `Agent Persona` | `./.agents/<slug>/AGENTS.md` | **Mutable** (primary target) | Strict YAML frontmatter (`name`, `description` as MCP `role`, optional `metadata.model` and `metadata.thinking`) + lean role-specific boundaries and collaboration contract. |
| `Agent-Only Skills` | `./.agents/<slug>/skills/<skill>/` | **Mutable** (primary target) | On-demand procedures owned exclusively by `<slug>` (`SKILL.md` with valid `name` + `description`). |

* **Workspace Root Pinning**: `./` strictly denotes the active repository root; never create `.agents/` inside nested subdirectories.
* **Reserved Slugs**: `main` (foreground coordinator alias), `lead` (package-managed foreground coordinator persona), and `skills` (shared team skills directory) are reserved; never create `./.agents/main/`, `./.agents/lead/`, or `./.agents/skills/AGENTS.md`.
* **Mutual Exclusion**: Changes belonging in global rulebooks, global skills, or workspace root `./AGENTS.md` are out of scope for `team-authoring`—report the boundary and route them outside this skill.

---

## 2. Non-Negotiable Governance Gates

| Gate | Enforcement Rule |
| ----- | ----- |
| `Interactive Approval` | Always run Phase 1 (Audit) and present a concise change plan (target slugs, operation, role boundaries, optional `metadata`, files to create/edit/remove) before writing any file. Wait for explicit user approval unless the user already approved the exact scope in the current request, or an active unattended orchestrating workflow explicitly authorized non-destructive operations (`CREATE AGENT`, `UPGRADE AGENT`, `SPLIT AGENT`, `PROMOTE SKILL`). Destructive `RETIRE / CONSOLIDATE` operations and managed-folder conflicts ALWAYS require explicit user approval. |
| `Direct Roster Ownership` | Every user-owned specialist persona and skill under `./.agents/` is directly inspectable and editable upon explicit user approval, without requiring extra ownership markers. |
| `Managed Folders Read-Only` | Any folder under `./.agents/` carrying a `.pi-team-managed.json` marker **and every nested folder or file inside it** (such as `./.agents/lead/skills/*`) is package-owned, non-customizable, and read-only. Never edit, upgrade, split, or promote into a managed tree; the next session start resets any drift. Decline requests to modify `lead` cleanly (never suggest a differently named replacement lead persona); route custom workflows to a differently named shared skill under `./.agents/skills/` and domain work to specialist personas under `./.agents/<slug>/`. |
| `Surgical Edits Only` | Re-read every existing `./.agents/<slug>/AGENTS.md` or `SKILL.md` immediately before editing and apply minimal `SEARCH/REPLACE` deltas; never blind-overwrite existing refinements. |
| `Strict Frontmatter Contract` | Every `./.agents/<slug>/AGENTS.md` MUST pass `pi-team`'s strict YAML frontmatter validator (see `references/agent-blueprint.md` for exact schema and YAML quoting rules) or `mcp__team__get_agent_profile({ slug })` and `mcp__team__spawn_agent({ slug })` will reject it. |
| `Portability & Sanitization` | Never bake OS-specific shell assumptions, absolute host paths, usernames, client-specific home directories, secrets, tokens, or PII into any agent persona or skill. |
| `Durable Role` | Every persona MUST describe a standing function on the workspace, technology, or module rung of the granularity ladder (`references/agent-blueprint.md`) that still has work after the current deliverable ends. Reject a task persona whose slug or description names one deliverable; route that work to the lead or an existing broader specialist. |

---

## 3. Agent `AGENTS.md` Admission Filter & Sizing

Because `pi-team` stacks `./.agents/<slug>/AGENTS.md` *after* the global rulebook and workspace `./AGENTS.md` inside spawned workers, a directive belongs in `./.agents/<slug>/AGENTS.md` **only if it passes all four gates**:

1. **Role-Specific Delta**: Applies specifically to `<slug>`'s domain, ownership boundaries, or handoff protocol—never repeat rules already stated in global `AGENTS.md` or workspace `./AGENTS.md`.
2. **Always-On for This Persona**: Needed on virtually every turn `<slug>` runs; move situational multi-step procedures, checklists, and templates into `./.agents/<slug>/skills/<skill>/SKILL.md`.
3. **Observable & Actionable**: Expressible as concrete owned paths/domains, non-goals, escalation triggers, or verification criteria—reject vague platitudes (*"be thorough"*, *"write good code"*).
4. **Compact Budget**: Target `<= 150` physical lines (hard ceiling `<= 200` lines). Exceeding `200` lines triggers a `SPLIT AGENT` operation.

---

## 4. Four-Phase Team Authoring Workflow

### Phase 1: Pre-Flight Roster Audit

1. **Inspect Catalog, Live Status & Diagnostics**: Call `mcp__team__list_agents()` to collect the foreground session plus every valid specialist (`slug`, `name`, `role`, `skills`, `metadata`, `status`, `activity`, `is_self`, `launch`) and any `diagnostics` for invalid `AGENTS.md` files, noting which specialists are currently `online` so renames or retirements do not disrupt running workers.
2. **Audit Managed Trees**: Check `./.agents/` for `.pi-team-managed.json` markers. Report every marker-bearing folder **and all descendants inside it** as package-owned and read-only, and exclude them from the change plan.
3. **Inspect Candidate Profiles**: Call `mcp__team__get_agent_profile({ slug })` on relevant existing specialists to inspect their `role`, `metadata`, `status`, and `skills` summaries (`{ name, description }`) without reading private bodies unnecessarily.
4. **Check Baseline Rulebooks**: Skim workspace `./AGENTS.md` (if present) and `./.agents/skills/` headers to prevent duplicating project-wide rules or already-shared skills.
5. **Measure Overlap**: Estimate role overlap (`domain + owned files + lifecycle + durability horizon`) against existing specialists to pick the right operation in Phase 2.

### Phase 2: Deterministic Operation Selection

| Operation | Qualification Criteria | Action |
| ----- | ----- | ----- |
| `NO-OP` | An existing specialist already covers the capability and role cleanly. | Propose zero file writes; explain which `@<slug>` owns the work. |
| `CREATE AGENT` | Distinct standing domain/lifecycle (`< 60%` overlap with every existing specialist) and passes the `Durable Role` gate (at least two plausible future assignments or one standing responsibility). | Mint `./.agents/<slug>/AGENTS.md` (strict frontmatter + optional `metadata` + lean body) and starter `./.agents/<slug>/skills/` only if needed. |
| `UPGRADE AGENT` | Existing user-owned specialist owns the domain (`>= 60%` overlap) or `mcp__team__list_agents()` flagged invalid frontmatter. | Re-read `./.agents/<slug>/AGENTS.md`; apply surgical `SEARCH/REPLACE` to fix frontmatter, tune `metadata`, tighten role boundaries, or add/upgrade an agent skill. |
| `SPLIT AGENT` | Persona `AGENTS.md` exceeds `200` lines or mixes distinct domains/lifecycles. | Execute **Vertical Split** (extract procedures to `./.agents/<slug>/skills/`) or **Horizontal Split** (carve out a sibling `./.agents/<slug-b>/` with mutually exclusive `description` boundaries). |
| `PROMOTE SKILL` | Same workflow is needed by the lead and/or `>= 2` specialists, or a user wants a custom project workflow alongside managed skills. | Move or create the skill under shared `./.agents/skills/<skill>/` (never inside a managed tree) and remove duplicates from individual agent `skills/` folders. |
| `RETIRE / CONSOLIDATE` | Two specialists heavily overlap or a role is obsolete. | Despawn if running (`mcp__team__despawn_agent({ handle })`), merge unique boundaries into the surviving `@<slug>`, update peer references, and remove the retired `./.agents/<slug>/` directory. |

### Phase 3: Approval & Surgical Mutation

1. Present the proposed operation, target paths, exact frontmatter (`name`, `description`, optional `metadata`), and role boundaries and obtain explicit user approval (or log the concise plan and proceed when an active unattended orchestrating workflow explicitly authorized a non-destructive operation; always wait for explicit user approval on `RETIRE / CONSOLIDATE` or managed-folder conflicts).
2. Execute minimal, clean writes:
   * Choose a non-reserved directory `<slug>` (not `main`, `lead`, or `skills`) matching frontmatter `name` (lowercase kebab-case; see `references/agent-blueprint.md`).
   * Craft `description` as a peer-routing contract (positive ownership + collaboration interfaces + negative delegation boundaries) because the lead and peer workers see *only* `description` + `metadata` + skill summaries via `mcp__team__*` and never the `AGENTS.md` body.
   * Follow `references/coordination-norms.md` when choosing optional `metadata.model` and `metadata.thinking` (omit `metadata.model` by default for contributor portability) and encoding `mcp__team__*` collaboration norms.

### Phase 4: Post-Mutation Verification Gate

Verify **every** check before completing:

1. **MCP Roster & Diagnostics Check**: Call `mcp__team__list_agents()` and confirm every created/updated `<slug>` appears in `agents` with **zero** `diagnostics` entries for touched slugs.
2. **MCP Profile Exposure Check**: Call `mcp__team__get_agent_profile({ slug })` for each created/updated agent and confirm `name`, `role`, `metadata`, and `skills` summaries render cleanly and unambiguously (no body leakage).
3. **Manual Fallback (When `team` MCP Is Unavailable)**: Confirm the directory `<slug>` is valid and not reserved (`main`, `lead`, `skills`), frontmatter opens/closes with `---` and satisfies the exact schema and YAML quoting rules in `references/agent-blueprint.md`, every skill has a non-empty `description`, and body stays `<= 200` lines.
4. **Traceability**: Report each mutated path and operation (`CREATED`, `UPGRADED`, `SPLIT`, `PROMOTED`, `RETIRED`), reminding the lead that any updated running worker should be restarted via `mcp__team__despawn_agent({ handle })` + `mcp__team__spawn_agent({ slug })` to pick up new frontmatter or skills.

---

## 5. Progressive-Disclosure Reference Index

Load bundled reference docs on demand using bare skill-relative paths when deeper guidance is needed:

* Read `references/agent-blueprint.md` when verifying the exact directory `<slug>`, `AGENTS.md` frontmatter, and `metadata` schema, checking YAML quoting and silent-skip rules, drafting a new persona from the lean template, reviewing Pass/Reject admission examples, or executing a vertical/horizontal split.
* Read `references/coordination-norms.md` when crafting peer-routing `description` strings, choosing `metadata` profiles, resolving overlap between sibling roles, or embedding unified `mcp__team__*` spawning, messaging, and async turn-yield norms.

---

## 6. Gotchas & Failure Modes

* **Missing or Invalid Frontmatter Blocks Spawning**: *Symptom*: `mcp__team__spawn_agent({ slug })` fails or `mcp__team__list_agents()` skips the specialist with a diagnostic warning. *Remedy*: Verify `name`, `description`, and optional `metadata.{model,thinking}` satisfy `references/agent-blueprint.md` with zero XML tags.
* **Unquoted YAML Special Characters**: *Symptom*: Valid-looking `description` containing `: ` (colon-space) or leading `#`, `[`, `{`, `@` fails YAML parsing. *Remedy*: Quote `description` in double or single quotes whenever it contains YAML punctuation or `: `.
* **Bare Model Name Without Provider**: *Symptom*: `metadata.model: claude-sonnet-4-5` fails validation. *Remedy*: Always specify `<provider>/<model>` (or multi-segment `<provider>/<org>/<model>`), or omit `metadata.model` to inherit Pi's default model.
* **Silent Roster Skips (Zero Diagnostics)**: *Symptom*: A new folder or skill never appears in `mcp__team__list_agents()` and produces no diagnostic warning. *Remedy*: Check for uppercase/invalid directory names (must match `/^[a-z0-9][a-z0-9_-]{0,63}$/`), symlinks resolving outside `./.agents/`, or `SKILL.md` files missing a frontmatter `description`.
* **Invisible Private Body Causes Misrouted Tasks**: *Symptom*: The lead or peers message the wrong specialist because ownership rules were placed only in the `AGENTS.md` body. *Remedy*: Put primary ownership and explicit `"Do NOT assign ..."` boundaries directly inside frontmatter `description`.
* **Duplicate Workspace Rules Bloat Context**: *Symptom*: Agent `AGENTS.md` copies build/test commands or repo conventions already in `./AGENTS.md`. *Remedy*: Delete duplicates; `pi-team` always stacks workspace `./AGENTS.md` before the worker body.
* **Task-Shaped Persona**: *Symptom*: The slug or description names one change, branch, feature, or deliverable, so the specialist has nothing to own once that work lands. *Remedy*: Restate standing ownership at the highest granularity rung that keeps boundaries unambiguous, or choose `NO-OP` and let the lead or an existing specialist handle the one-off work.
* **Managed Folder Edit Is Reset**: *Symptom*: Edits inside a marker-bearing managed folder or any subfolder under it (such as `./.agents/lead/skills/`) disappear after the next session start. *Remedy*: Never edit any path inside a managed tree; place custom workflows in a differently named shared skill under `./.agents/skills/`.
