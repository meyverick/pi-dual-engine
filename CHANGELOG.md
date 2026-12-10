# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

## 0.5.1 - 2026-12-10

### Changed
- `pi-team`: update `team-apply` so `@lead` is the sole local committer at verified milestones (creating a dedicated explicit-path Phase 3 roster commit and a Phase 6 clean-exit change commit inside git repos, leaving incomplete work uncommitted on escalation) while keeping spawned specialists forbidden from committing and keeping `openspec archive` and `git push` forbidden.

## 0.5.0 - 2026-12-10

### Added
- `pi-team`: add the `team-apply` coordinator skill to the packaged `lead` persona, which delivers an already-planned OpenSpec change unattended by orchestrating `team-staffing`, conditional non-destructive `team-authoring`, wave-based `team-tasking`, and a bounded `openspec-verify-change` fix loop; refresh the other lead skills, persona, README, and wiki to match.

## 0.4.1 - 2026-12-10

### Changed
- `pi-team`: register the session-only `team` MCP server (main session and spawned workers) through the `pi-mcp-adapter` runtime-register event when an adapter answers, sending no `exposure`/`lifecycle` (removing the per-start `ignored settings exposure: direct` warning), then make one best-effort, silently swallowed, bounded (3 s, unref'd and cleared on shutdown) `list_agents` warm-up call through the adapter's runtime-tool-call event so the server is connected and its tools are known before the first model turn without requiring `connect` first. When no adapter answers or it rejects the registration, fall back to Pi's `registerMcpServer` with `exposure: "direct"` and make no warm-up call; shutdown disposes the adapter registration or unregisters the fallback. No change to the MCP tools, their schemas, the roster, or the hub.

## 0.4.0 - 2026-12-09

### Added
- `pi-team`: add the read-only `get_action_log({ agent?, limit? })` MCP tool (exposed to both `main`/`lead` and spawned workers) backed by a bounded in-memory `ActionLogStore` (1,000-entry ring buffer) capturing foreground tool executions, worker RPC tool executions, worker lifecycle transitions (`online`, `despawned`, `exited`), and team messages with ISO-8601 timestamps, `@handle` and `main`/`lead` alias filtering, optional `limit` (returning all retained matches when omitted), self-exclusion, and `mcp__team__get_action_log` TUI rendering.
- `pi-team`: update packaged `lead` persona, `team-tasking`, `coordination-norms.md`, and `wiki/index.md` to document `get_action_log` usage, anti-polling rules, and session ephemerality.

## 0.3.0 - 2026-12-08

### Added
- `pi-sidekick`: lead-session actions in the Sessions view ("New Lead Session" beside `+`, "Start as Lead" on every session row), shown only when `pi-team` is installed, backed by per-terminal launch-mode tracking that keeps one terminal per session file and explains a mode mismatch instead of opening a duplicate.
- Optional `metadata` mapping in `./.agents/<slug>/AGENTS.md` frontmatter supporting strictly validated `model` (`<provider>/<model>`) and `thinking` (`off | minimal | low | medium | high | xhigh | max`) fields used automatically when spawning specialists.
- Main-session-owned loopback HTTP hub and unified `team` MCP server in `pi-team` (`list_agents`, `get_agent_profile`, main-only `spawn_agent` and `despawn_agent`, and lean async in-memory `send_message` and `read_messages`), enabling classic `pi` sessions to spawn, coordinate, and despawn `pi --mode rpc` specialist workers with linked `parentSession` transcripts, turn-lifecycle wakeup nudges, loop guardrails, and interactive `/team` inspection.
- `pi --lead` flag running the session as the managed `lead` coordinator persona (`@lead`, also reachable as `@main`), with persona body stacking, trust-gated skills, session memory via a `pi-team.persona` entry, and an untrusted-project packaged fallback.

### Removed
- **BREAKING**: Retire the shared `team-coordination`, `team-authoring`, `team-staffing`, and `team-tasking` managed skills; the coordinator playbooks move into the managed `lead` persona and are discovered only in `--lead` sessions. Owned copies are removed by a marker-checked retire step.
- **BREAKING**: `lead` becomes a foreground-only slug; spawning `lead` via `spawn_agent` is rejected (start it with `pi --lead` instead).

### Changed
- **BREAKING**: Merge `pi-messenger` (`modules/messenger`) into `pi-team` (`modules/team`) and remove `modules/messenger`, retiring the detached per-project messenger daemon, `<project>/.pi/messenger/` on-disk mailboxes, `teams.json` registry, and separate `messenger` MCP server.
- **BREAKING**: Retire standalone foreground persona flags and commands (`pi --agent <slug>`, `/agent`, `/agent off`, `/agent add`, `/messenger`, and the standalone stdio `dist/mcp.js` server) in favor of classic `pi` orchestration with `spawn_agent`, `despawn_agent`, and `/team`.
- **BREAKING**: Make `team-tasking` and all packaged `pi-team` resources 100% methodology-agnostic (zero OpenSpec mentions); `team-tasking` delegates one bounded task to one online specialist, yields the turn for async `[team]` wakeup, paginates `read_messages`, and runs at most one bounded verification-fix round on failure.
- Update the coordinator skill suite for unified `pi-team`: `team-member-creation` is renamed `team-authoring`, `team-dispatch` is narrowed into `team-tasking`, and `team-staffing` leaves `examples/delivery-team/`. The `team-authoring`, `team-staffing`, and `team-tasking` skills ship inside the `lead` persona, which is reconciled into a project's `./.agents/lead/` on every trusted main session and discovered only in `--lead` sessions; the suite is project-owned and remains after `pi-team` is uninstalled.
- Simplify `examples/delivery-team/` to the `backend`/`frontend` personas plus the OpenSpec-specific `team-propose` skill.
- `lead` is now an alias for the foreground session in every session, alongside `main`: `send_message`, `get_agent_profile`, and `/team` accept either, `list_agents` shows the foreground row once with the other alias annotated and no separate `lead` roster entry in a plain session, and `spawn_agent("lead")` is still rejected. Shipped skills, the example team, and project personas now address the coordinator as `@lead`.
- Audit and harden all packaged `lead` persona resources (`AGENTS.md`, `team-authoring`, `team-staffing`, `team-tasking`, and `references/`): dependency-ordered operating loop, explicit async turn-yield and session ephemerality, non-customizable managed-tree descendant protection, reserved `skills` slug, YAML quoting and silent-skip traps, `metadata` selection guidance, shared `./.agents/skills/` staffing checks, and standardized `mcp__team__*({ ... })` signatures.

### Fixed
- Reset any local drift in the managed `./.agents/lead/` folder at session start: compare the on-disk tree (hash v2 over files, directories, symlinks, and other entries, ignoring `.DS_Store`, `Thumbs.db`, and `desktop.ini`) with the package source and replace on difference with one `pi-team: reset managed <name> (local edits discarded)` notice. Package updates over unmodified content refresh quietly, legacy `schema: 1` markers refresh once without a notice, and managed folders are package-owned (a customized skill belongs under a different name).

## 0.2.4 - 2026-11-24

### Fixed
- Prevent sibling `tool_result` hooks (such as `caveman-native.js`) from re-masking `retrieve` tool results back into `[CommandResult] ccr://...` stubs across both Caveman (`ccr_*`) and Headroom (hex) handles, regardless of extension load order, by buffering recovered content per `toolCallId` (capped at 64 entries) and restoring modified text across `tool_result` and `message_end`.

## 0.2.3 - 2026-11-16

### Fixed
- Declare `typebox` as a devDependency so `bun test` loads all test files in clean installed-package environments without hoisted transitive deps (issue #3).
- Resolve backslash-rooted Windows shim targets (e.g. `%dp0%\\...` node shims and nested `.cmd` forwards) against the shim directory instead of probing them as-is, fixing the two `windows-spawn` failures on Windows (issue #3).

## 0.2.2 - 2026-11-16

### Fixed
- Forward `thinkingLevelMap` (and optional `compat`, `inputLimits`) from registry models in `groupChatModels`, closing the last strip point end to end (follow-up to `0.2.1`, issue #4).

## 0.2.1 - 2026-11-16

### Fixed
- Preserve `thinkingLevelMap` (and optional `compat`, `inputLimits`) through `planProviderConfig` so re-registered models keep all supported thinking levels (`xhigh`/`max` no longer capped at `high`; `null`-disabled levels stay disabled).

## 0.2.0 - 2026-11-10

### Changed
- **BREAKING**: Rename npm package `pi-extension-dual-engine` -> `pi-dual-engine` (no behavior change; update Dependents to the new name).

### Fixed
- Windows `spawn caveman ENOENT` crash: npm `.cmd` shims resolve to direct `node` execution, native binaries run directly, no console window appears, and failed spawns degrade honestly instead of throwing `uncaughtException`.

### Added
- Root `bunfig.toml` scopes bare `bun test` discovery to first-party code, excluding read-only `references/` checkouts.

## 0.1.0 - 2026-11-02

### Added
- Initial project structure.
- `extension/`: the `dual-engine` pi extension. It derives one compression owner per
  provider from model metadata, verifies both engines by identity, adopts a running
  engine or starts an absent one under a per-port lock, registers Headroom-backed
  providers for the session only, and exposes a single `retrieve` tool that
  dispatches by recovery-handle shape.
- Six-slot module gate: format, lint, test and build lanes plus a headless pi smoke
  test that asserts one retrieval tool declaration.
- Module wiki covering install, configuration, internals and extension points.

### Fixed
- Derive from credentialed chat models only, so an unusable provider never influences routing.
- Register providers with an explicit model projection instead of runtime registry objects, which
  broke `registerProvider` for every assigned provider.
- Start the engines the current providers prefer before deriving, so a cold start is not a no-op.
- Treat a proxy serving a different upstream as a foreign instance: refuse it and never spawn onto
  its port.
- Stop started engines at session end: resolve the listening pid for Headroom's forked worker and
  use Caveman's own teardown for its proxy.
