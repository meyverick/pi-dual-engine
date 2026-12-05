# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## Unreleased

### Changed
- **BREAKING**: `pi-messenger` keeps its state in `<project>/.pi/messenger/` instead of the global `~/.pi/agent/messenger/` directory, and runs one daemon per project instead of one shared daemon. Existing threads under the legacy global directory are no longer read (the directory is left untouched; delete it by hand once it is not needed).
- **BREAKING**: messenger sessions without an explicit agent identity (`--agent`, `--messenger-agent`, `PI_AGENT_SLUG`/`PI_MESSENGER_AGENT`, `/messenger as`, or a recorded identity) take no part in messaging: no daemon, no MCP server, no roster scan, no presence. Ephemeral `session-*` handles are gone, and `/name` no longer mints a handle.
- **BREAKING**: a duplicate handle claim is refused outright with an error; there is no ephemeral fallback, and the session stays out instead.
- **BREAKING**: presence, live delivery, and thread namespaces are scoped per team. Sessions in different teams are mutually invisible; a session with no team sees only itself.
- **BREAKING**: threads live under per-team folders (`<state>/<team-UUID>/threads.json`); threads created before this change move once into a member-less `legacy` team that stays readable and writable. Same slugs in different teams are unrelated threads, referenced cross-team as `slug@<id>`.
- **BREAKING**: `pi-team` reserves `add` as a `/agent` subcommand (`/agent add <slug> [...]` creates linked teammate sessions); a persona literally named `add` can still start via `pi --agent add`.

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
