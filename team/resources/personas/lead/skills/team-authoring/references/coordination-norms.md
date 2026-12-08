# Coordination Norms (`references/coordination-norms.md`)

Guidance for crafting unambiguous peer-routing `description` fields, choosing `metadata` profiles, and embedding unified `pi-team` MCP collaboration norms into specialist agents.

---

## 1. Crafting High-Signal `description` (`role`) Contracts

The lead and peer workers calling `mcp__team__list_agents()` or `mcp__team__get_agent_profile(slug)` **never** see the `AGENTS.md` body—they only see `slug`, `name`, `role` (your `description`), `metadata`, live `status`/`activity`, and `skills` summaries.

Write every specialist's `description` with three components inside `<= 1,024` characters (zero XML tags):

1. **Positive Ownership**: Concrete domains, artifacts, or module boundaries this specialist owns (*"Owns core domain logic, persistence schemas, and public service contracts."*).
2. **Collaboration Interfaces**: Primary handoff surfaces (*"Coordinates contract changes with @interface and reports verification results to @lead."*).
3. **Negative Delegation Boundaries**: Near-miss responsibilities explicitly routed elsewhere (*"Do NOT assign user-facing presentation, build packaging, or release automation."*).

### Role Description Anti-Patterns

| Weak Description | Problem | Stronger Rewrite |
| ----- | ----- | ----- |
| `"Helps with core development."` | Too vague; the lead cannot tell who owns domain logic vs. data storage vs. build tooling. | `"Owns core business logic, persistence schemas, and public service contracts. Do NOT assign presentation layers or deployment configuration."` |
| `"Generalist doing everything."` | Overlaps with every specialist and breaks deterministic routing. | Split into distinct specialist personas with non-overlapping domains and explicit negative boundaries. |
| `"Owns [core] and <storage> layers."` | Angle brackets look like XML tags and are rejected by `pi-team`'s strict validator. | `"Owns core domain and storage layers."` |
| `"Implements the payments webhook change."` | Names one deliverable; the persona expires when that work lands. | `"Owns payments integrations and their public contracts. Do NOT assign unrelated billing UI."` |

---

## 2. Unified `pi-team` MCP Lifecycle & Messaging Norms

`pi-team` exposes one unified `team` MCP server with role-scoped tools:

* **Discovery (All Sessions)**:
  * `mcp__team__list_agents()` — Inspect the foreground session and every valid `./.agents/<slug>/` specialist (`role`, `skills`, `metadata`, `status: "online" | "not_spawned"`, `activity: "idle" | "working"`, `is_self`, and `diagnostics`).
  * `mcp__team__get_agent_profile({ slug })` — Read one specialist's detailed skill descriptions and metadata before delegating or coordinating.
* **Lifecycle (Lead Only)**:
  * `mcp__team__spawn_agent({ slug })` — Launch a specialist worker (at most one active instance per slug) using its `AGENTS.md` `metadata` (`model` and `thinking`). Spawned workers never receive `spawn_agent` or `despawn_agent`.
  * `mcp__team__despawn_agent({ handle })` — Stop and remove a running worker once its assigned work is complete.
* **Lean Async Messaging (All Sessions)**:
  * `mcp__team__send_message({ to, body, topic? })` — Send an async message to one or more **online** handles (the lead or currently spawned peers), auto-creating or continuing an in-memory conversation. Messaging an unspawned specialist fails fast; the lead spawns required specialists first.
  * `mcp__team__read_messages({ conversation?, after_id?, limit? })` — Call without `conversation` to list active conversations and unread counts, or pass `conversation` to read messages and advance your read cursor.
* **Anti-Chatter Rule**: Never send empty acknowledgment messages (*"thanks"*, *"got it"*, *"sounds good"*) when no action, answer, or status change is required.

---

## 3. Refreshing Running Workers After Roster Edits

* Before renaming, editing, or retiring a specialist slug, call `mcp__team__list_agents()` to check whether `@<slug>` currently has `status: "online"`.
* If an online specialist's `AGENTS.md` frontmatter (`metadata.model`, `metadata.thinking`, `description`), body, or `skills/` were updated, the lead can apply the update cleanly by calling `despawn_agent({ handle: "<slug>" })` followed by `spawn_agent({ slug: "<slug>" })` when ready.
