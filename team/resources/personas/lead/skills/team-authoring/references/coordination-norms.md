# Coordination Norms (`references/coordination-norms.md`)

Guidance for crafting unambiguous peer-routing `description` fields, choosing `metadata` profiles, and embedding unified `mcp__team__*` collaboration norms into specialist agents.

---

## 1. Crafting High-Signal `description` (`role`) Contracts

The lead and peer workers calling `mcp__team__list_agents()` or `mcp__team__get_agent_profile({ slug })` **never** see the `AGENTS.md` body—they only see `slug`, `name`, `role` (your `description`), `metadata`, live `status`/`activity`, `launch` (on the active foreground persona), and `skills` summaries.

Write every specialist's `description` with three components inside `<= 1,024` characters (zero XML tags; quote the scalar if it contains `: ` or leading YAML punctuation):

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

## 2. Choosing `metadata` Profiles (`model` & `thinking`)

* **Omit `metadata.model` by default**: Shared repositories run across different contributor provider setups. Omitting `model` lets each spawned worker inherit Pi's configured default model safely. Pin `metadata.model` (in `<provider>/<model>` or `<provider>/<org>/<model>` format) only when a role explicitly requires a specific model.
* **Pin `metadata.thinking` intentionally**: Omit `thinking` for routine implementation roles to inherit the user's default; set `high` or `xhigh` for specialists doing deep architecture, security/performance auditing, or tricky concurrency work, and `low` or `minimal` for fast mechanical tasks.

---

## 3. Unified `pi-team` MCP Lifecycle & Messaging Norms

`pi-team` exposes one unified `team` MCP server (`mcp__team__*`) with role-scoped tools:

* **Discovery (All Sessions)**:
  * `mcp__team__list_agents()` — Inspect the foreground session (`@lead` or `@main`, annotated with its coordinator alias and `launch: "foreground"` when running as `lead`) plus every valid `./.agents/<slug>/` specialist (`slug`, `name`, `role`, `skills`, `metadata`, `status: "online" | "not_spawned"`, `activity: "idle" | "working"`, `is_self`, and `diagnostics`).
  * `mcp__team__get_agent_profile({ slug })` — Read one specialist's detailed skill descriptions and metadata without exposing its `AGENTS.md` body. Both `main` and `lead` resolve to the foreground session.
* **Lifecycle (Lead Only)**:
  * `mcp__team__spawn_agent({ slug })` — Launch a specialist worker (at most one active instance per slug) using its `AGENTS.md` `metadata` (`model` and `thinking`). Spawned workers never receive `spawn_agent` or `despawn_agent`.
  * `mcp__team__despawn_agent({ handle })` — Stop and remove a running worker once its assigned work is complete.
* **Lean Async Messaging (All Sessions)**:
  * `mcp__team__send_message({ to, body, topic? })` — Send an async message to one or more **online** handles (`@lead` / `@main` or currently spawned peers). `topic` is normalized to lowercase kebab-case (`<= 64` chars); omitting `topic` derives a conversation from sorted participants. Non-participants cannot post into an existing conversation (`FORBIDDEN`), while existing participants can add online recipients via `to`. Messaging an unspawned specialist fails fast.
  * `mcp__team__read_messages({ conversation?, after_id?, limit? })` — Call without `conversation` to list active conversations and unread counts without advancing read cursors, or pass `conversation` to read paginated messages (default `limit` 50, max 100; follow `has_more` and `next_after_id`) and advance your read cursor.
* **Action History (All Sessions)**:
  * `mcp__team__get_action_log({ agent?, limit? })` — Read-only chronological log of timestamped tool executions, worker lifecycle transitions, and team messages for the current session (backed by a bounded in-memory ring buffer; self-excluded from recording). Pass `agent` (accepts `@handle` and `main`/`lead` aliases) to filter to one member, or omit for the whole team; pass `limit` for the last `limit` matching entries, or omit to return all retained matches.
* **Async Turn-Yield & Wakeup Cap**: `mcp__team__send_message` returns immediately and does not wait for a reply. After sending, end your turn (never poll `read_messages`, `list_agents`, `get_action_log`, or sleep); `pi-team` automatically wakes idle recipients with a `[team]` nudge (bounded by the autonomous wakeup cap, default 10 consecutive turns).
* **Session Ephemerality**: Spawned workers, conversations, and the action log live in memory for the current Pi session only and do not persist across session restarts.
* **Anti-Chatter Rule**: Never send empty acknowledgment messages (*"thanks"*, *"got it"*, *"sounds good"*) when no action, answer, or status change is required.

---

## 4. Refreshing Running Workers After Roster Edits

* Before renaming, editing, or retiring a specialist slug, call `mcp__team__list_agents()` to check whether `@<slug>` currently has `status: "online"`.
* If an online specialist's `AGENTS.md` frontmatter (`metadata.model`, `metadata.thinking`, `description`), body, or `skills/` were updated, the lead applies the update cleanly by calling `mcp__team__despawn_agent({ handle: "<slug>" })` followed by `mcp__team__spawn_agent({ slug: "<slug>" })` when ready.
