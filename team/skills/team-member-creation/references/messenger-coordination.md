# Messenger & Team Coordination (`references/messenger-coordination.md`)

Guidance for crafting unambiguous peer-routing `description` fields and embedding `pi-team` + `pi-messenger` collaboration norms into created agents.

---

## 1. Crafting High-Signal `description` (`role`) Contracts

Teammates calling `mcp__team__list_team()` or `mcp__team__get_agent_profile(slug)` **never** see the `AGENTS.md` body—they only see `slug`, `name`, `role` (your `description`), and `skills` summaries.

Write every agent's `description` with three components inside `<= 1,024` characters (zero XML tags):

1. **Positive Ownership**: Concrete domains, artifacts, or module boundaries this agent owns (*"Owns core domain logic, persistence schemas, and public service contracts."*).
2. **Collaboration Interfaces**: Primary handoff surfaces (*"Coordinates contract changes with @interface and release checks with @verification."*).
3. **Negative Delegation Boundaries**: Near-miss responsibilities explicitly routed elsewhere (*"Do NOT assign user-facing presentation, build packaging, or release automation."*).

### Role Description Anti-Patterns

| Weak Description | Problem | Stronger Rewrite |
| ----- | ----- | ----- |
| `"Helps with core development."` | Too vague; teammates cannot tell who owns domain logic vs. data storage vs. build tooling. | `"Owns core business logic, persistence schemas, and public service contracts. Do NOT assign presentation layers or deployment configuration."` |
| `"Generalist doing everything."` | Overlaps with every specialist and breaks deterministic routing. | Split into distinct specialist personas or scope explicitly to `"Owns stakeholder discovery, work decomposition, and cross-agent handoffs. Do NOT edit implementation files directly."` |
| `"Owns <core> and <storage> layers."` | Contains XML-like angle brackets; rejected by `pi-team` strict validator. | `"Owns core domain and storage layers."` |

---

## 2. `pi-team` + `pi-messenger` Discovery & Messaging Norms

Encode concise versions of these operational norms in personas that collaborate with teammates:

* **Role Discovery (`pi-team` MCP)**:
  * Call `mcp__team__list_team()` to discover valid project teammates, their `role`, `skills`, and your own `is_self` marker.
  * Call `mcp__team__get_agent_profile(slug)` when you need a specific teammate's detailed skill descriptions before delegating or asking a question.
* **Live Presence & Threading (`pi-messenger` MCP)**:
  * Call `mcp__messenger__list_agents()` to check whether target teammates are currently online or offline.
  * Call `mcp__messenger__list_threads()` to inspect active or unread discussions you participate in.
  * Use `mcp__messenger__create_thread({ topic, participants, body })` for a new topic or task handoff (include exact file paths, interface contracts, or task identifiers).
  * Use `mcp__messenger__send_message({ thread, body })` to reply with concrete decisions, answers, blockers, or completion reports.
  * Use `mcp__messenger__read_thread({ thread })` to read unread updates and advance your read cursor.
  * Use `mcp__messenger__add_participants({ thread, participants })` to bring additional specialists into an existing discussion.
  * Use `mcp__messenger__resolve_thread({ thread })` once the discussion or handoff is finished.
* **Anti-Chatter Rule**: Never send empty acknowledgment messages (*"thanks"*, *"got it"*, *"sounds good"*) when no action, answer, or status change is required.

---

## 3. Handling Offline Teammates During Roster Changes

* Before renaming or retiring an agent slug, check `mcp__messenger__list_agents()` so you know whether a live session is actively bound to that handle.
* After creating or upgrading an agent, provide the user with the exact launch command (`pi --agent <slug>`) or interactive switch command (`/agent <slug>`), noting that `/agent <slug>` reloads the session to pick up updated skills and `--self` identity.
