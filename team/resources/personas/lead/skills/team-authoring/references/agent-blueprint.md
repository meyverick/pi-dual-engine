# Agent Blueprint (`references/agent-blueprint.md`)

Exact specification, language-agnostic template, admission examples, and split mechanics for `./.agents/<slug>/AGENTS.md` and `./.agents/<slug>/skills/`.

---

## 1. Strict `AGENTS.md` Frontmatter & Slug Contract

`pi-team` enforces these exact rules before spawning a specialist worker or listing it over MCP:

| Field | Required | Rules |
| ----- | ----- | ----- |
| Directory `<slug>` | Yes | Matches `/^[a-z0-9][a-z0-9_-]{0,63}$/` and is not `main` (reserved as the alias of the foreground coordinator) and should avoid `lead` (the package-managed coordinator persona); strongly prefer lowercase kebab-case matching frontmatter `name`. Must stay inside `./.agents/` (no escaping symlinks). |
| `name` | Yes | String, trimmed length `1..64`, matches `/^[a-z0-9-]+$/`, no leading or trailing `-`, no consecutive `--`, no XML tags. |
| `description` | Yes | String, trimmed non-empty, length `1..1,024`, no XML tags. Exposed directly as `role` in `mcp__team__list_agents()` and `mcp__team__get_agent_profile(slug)`. |
| `metadata` | No | Optional YAML mapping. Extra non-reserved keys are ignored; `model` and `thinking` are strictly validated when present. |
| `metadata.model` | No | Non-empty `provider/model` string (for example `anthropic/claude-sonnet-4-5`), no whitespace, no XML tags. When omitted, spawned workers inherit Pi's configured default model. |
| `metadata.thinking` | No | One of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`. When omitted, spawned workers inherit Pi's configured default thinking level. |

* Frontmatter MUST begin on line 1 with `---` and close with `---`.
* `AGENTS.md` is the single source of truth for model and thinking configuration (`spawn_agent` accepts no runtime overrides).
* `pi-team` strips the YAML frontmatter block when injecting `./.agents/<slug>/AGENTS.md` into worker `contextFiles` during `before_agent_start`.

### Persona Granularity Ladder

Prefer the highest rung that still has an unambiguous ownership boundary; descend only when the boundary would otherwise be vague. Every rung above `task` is durable.

| Rung | Shape | Example | Durable? |
| ----- | ----- | ----- | ----- |
| Workspace function | One function across the whole project | `verification-engineer`, `release-engineer` | Yes |
| Technology function | One function within a technology or toolchain | `<technology>-engineer` | Yes |
| Module role | One product surface or module | `<module>-engineer` | Yes while the module exists |
| Task persona | One change, feature, or deliverable | `<change>-implementer` | No - reject |

* **Durability test**: if every active change were finished tomorrow, what would this persona do next? An empty answer means it is a task persona.
* **Reuse test**: name at least two plausible future assignments, or one standing responsibility.
* A persona whose slug or description names one deliverable MUST be rejected in favor of the lead or an existing broader specialist.

---

## 2. Lean Stacked Persona Template (`<= 150` Lines Target, `<= 200` Ceiling)

Illustrative language- and stack-agnostic structure (adapt paths, metadata, and roles to the active project):

```markdown
---
name: core-service
description: Owns core domain logic, data persistence, and public service interfaces under the project's core modules. Coordinate with @interface on contract changes and report progress to @lead. Do NOT assign user-facing presentation, build packaging, or infrastructure configuration.
metadata:
  model: anthropic/claude-sonnet-4-5
  thinking: high
---

# Core Service Owner (`@core-service`)

## Scope & Ownership
- **Owns**: Core business logic, persistence schemas, and public interface contracts.
- **Does NOT own**: User-facing presentation (`@interface`), end-to-end release validation (`@verification`).

## Working Invariants
- Preserve backwards compatibility on public interfaces unless a breaking contract change is agreed with `@lead` and affected specialists via `send_message`.
- Include reversible migration or rollback guidance whenever changing persisted data formats.

## Collaboration Protocol
- Inspect online peers and roles via `mcp__team__list_agents()` and `mcp__team__get_agent_profile(slug)` before escalating cross-domain questions.
- Read incoming discussions with `mcp__team__read_messages` and reply via `mcp__team__send_message` only with concrete decisions, blockers, or completion status; avoid empty acknowledgment messages.

## Verification
- Run the domain unit and contract test suites defined in workspace `./AGENTS.md` before reporting completion to `@lead`.
```

---

## 3. Stacked-Body Admission Examples (Pass vs. Reject)

| Candidate Directive | Verdict | Rationale |
| ----- | ----- | ----- |
| `"Preserve backwards compatibility on public module contracts; coordinate breaking changes with @interface."` | **PASS** | Role-specific boundary and collaboration invariant not in workspace `./AGENTS.md`. |
| `"Run the repository's build, lint, and test suite before committing."` | **REJECT** | Project-wide build/lint rule belongs in workspace `./AGENTS.md`, not repeated per agent. |
| `"Write clean, maintainable, well-tested code."` | **REJECT** | Non-verifiable platitude with zero operational leverage. |
| `"18-step zero-downtime data migration runbook with procedural commands."` | **REJECT -> SKILL** | Situational procedure belongs in `./.agents/<slug>/skills/<workflow>/SKILL.md`. |
| `"Always read local tool config from a user home directory path."` | **REJECT** | Host- and OS-specific path assumption violates portability. |

---

## 4. Agent-Only Skills vs. Shared Skills

* **Agent-Only Skill (`./.agents/<slug>/skills/<skill>/SKILL.md`)**: Loaded by `pi-team` only inside the spawned `<slug>` worker when the project is trusted. Use when a procedure belongs exclusively to `<slug>`.
* **Shared Team Skill (`./.agents/skills/<skill>/SKILL.md`)**: Discovered automatically for the lead and every worker in the repository. Use `PROMOTE SKILL` when `@lead` or `>= 2` specialists rely on the same workflow.
* Every skill file (`<skill>/SKILL.md` or top-level `<skill>.md`) MUST contain YAML frontmatter with a non-empty `description` (and kebab-case `name` matching the directory/file) so `mcp__team__list_agents()` and `mcp__team__get_agent_profile(slug)` surface it.

---

## 5. Vertical & Horizontal Split Playbook

* **Vertical Split** (single cohesive role, `AGENTS.md > 200` lines):
  1. Keep ownership boundaries, working invariants, collaboration protocol, and verification summary in `./.agents/<slug>/AGENTS.md` (`<= 150` lines).
  2. Extract step-by-step runbooks, templates, or lookup tables into `./.agents/<slug>/skills/<workflow>/SKILL.md`.
  3. Re-verify via `mcp__team__get_agent_profile(slug)` that extracted skills appear in `skills`.
* **Horizontal Split** (one persona mixes two distinct domains or lifecycles):
  1. Narrow the existing `./.agents/<slug-a>/AGENTS.md` `description` and body to Domain A.
  2. Create sibling `./.agents/<slug-b>/AGENTS.md` for Domain B.
  3. Add mutually exclusive `"Do NOT assign ..."` delegation clauses to both `description` fields so the lead and peers route messages unambiguously.
