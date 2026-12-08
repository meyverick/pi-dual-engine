# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.3.0] - 2026-12-08

### Added

- Lead-session actions in the Sessions view: "New Lead Session" (`$(organization)`) beside `+` to launch `pi --lead`, and "Start as Lead" in every session row's context menu to resume with `--session <file> --lead`, shown automatically while `@meyverick/pi-team` is installed in global or workspace Pi settings.
- Per-terminal launch-mode tracking keeps one terminal per session file and explains a `plain` vs `lead` mode mismatch instead of opening a duplicate tab.
- Linked sessions nest under their parent in the Sessions view, newest first,
  with orphans at the top level carrying an orphan badge; cycles and
  self-references terminate with each session rendered once.
- Read-only session viewer: clicking a linked child opens its bounded transcript
  (512 KiB tail with truncation notice) in a virtual document with no terminal;
  the context menu offers the viewer for any session.
- Cascade delete: deleting a session removes every descendant through
  `parentSession` deepest-first with trash semantics, after one confirmation
  naming the session count, and refuses while any target is open in a terminal.
  No live spawned or despawned status is shown.

## [0.2.0] - 2026-11-30

### Added

- Sessions with background child runs expand to show them under the parent
  session, with the current turn's runs listed directly and earlier turns
  grouped in an "Earlier turns" folder, newest first; clicking a run opens
  its recorded output read-only. Verified against pi-subagents 0.90.0;
  foreground children leave no run behind and are not listed.

### Changed

- Activating a session row focuses its open terminal tab instead of opening
a duplicate; a new terminal opens only when that session is not already
running in this window. Two quick activations share one open.

### Fixed

- Open a run's recorded output when its row is clicked, not only from its
  context menu; the click sends the plain run and was previously ignored.

## 0.1.1 - 2026-10-28

### Added

- Cancel a running package operation or pi self-update from its progress
  notification: the CLI process group is terminated and the outcome is reported
  as cancelled, with the package list refreshed from disk.
- Delete a session from its context menu: the file moves to the platform trash,
  and the action is refused while that session is running in a terminal.
- Pi activity-bar container with a Sessions view and a Pi Extensions view.
- Sessions view lists the open folder's pi sessions by name, newest first, and
  opens them as editor-area terminals; the toolbar button starts a new session.
- Pi Extensions view lists installed packages by scope with Update and
  Uninstall context actions, followed by `/reload` in open sessions.

### Changed

- Start the Pi Extensions and Pi Config views collapsed in the Pi container on
  first install, leaving the Sessions view expanded.
- Confine session reports to the extension's identity directory by validating the
  terminal identifier, and sweep reports older than seven days at activation.
- Probe PATH candidates in order and stop at the first match, and reuse a failed
  lookup for five seconds, so a cold resolve costs one probe and repeated actions
  no longer respawn a login shell.
- Revalidate npm registry metadata with a conditional request and keep the
  validator across windows, so an unchanged package costs a 304 instead of a
  full manifest.
- Reuse a session summary while its file's size and modification time are
  unchanged, and produce one listing at a time, so a Sessions refresh costs work
  proportional to what changed instead of to the whole corpus.
- Start version checking when a Sessions or Pi Extensions view is first shown
  instead of at activation, queue one more check when refresh is pressed during
  a check, and cap registry reads at six in flight.
- Read pi's settings once per Pi Extensions refresh instead of once per scope
  group.
- Run pi CLI commands with per-command execution budgets, terminate the whole
  process group on timeout, and decode child output once instead of
  re-concatenating every chunk.
- Read only the tail of a session file to rename it, and skip JSON parsing of
  records the summary no longer needs.
- Probe PATH candidates concurrently, share one executable probe between
  concurrent callers, and request abbreviated npm registry metadata while
  releasing rejected response bodies.

### Fixed

- Do nothing, instead of raising an error, when Rename, Delete, Update, or
  Uninstall is invoked from the Command Palette with no selected row.
- Escalate a terminated CLI process group from SIGTERM to SIGKILL after two
  seconds, so a process that ignores the polite signal cannot outlive the
  operation.
- Order SemVer prerelease identifiers numerically, so `1.4.0-beta.2` ranks below
  `1.4.0-beta.10`.
- Allow renaming a session whose terminal process has exited, and keep a
  reloaded new-session terminal counted as running for the update guard.
- Dispose the Extensions and Config view emitters when the extension
  deactivates.
- Track the session each terminal is actually running instead of the one it was
  launched with, through a bundled pi extension that reports session switches, so
  the rename guard follows `/resume`, `/new`, `/fork`, and `/clone`.

## 0.1.0 - 2026-10-13

### Added
- Initial project structure.
