# Contributing to pi-team

Thanks for helping improve `@meyverick/pi-team`. This guide covers the package itself; the repository root holds the workflow configuration.

## Prerequisites

- Bun 1.x - build, tests, formatting.
- Node.js 22+ - only needed when running against a real Pi host.

## Set Up

```bash
bun install
```

## Gates

Run the full module gate before opening a pull request:

```bash
bun run check
```

It runs, in order:

| Step | Command | What it enforces |
| --- | --- | --- |
| format | `biome format src test scripts` | Check only; fix with `bunx biome format --write src test scripts` |
| lint | `biome lint src test scripts && tsc --noEmit` | Lint plus strict typecheck |
| test | `bun test` | All suites under `test/` |
| build | `bun build ...` | The `dist/index.js` extension entry |

A single suite runs with `bun test test/<file>.test.ts`.

## What to Change

- `src/` - extension code; `test/` - matching suites; `resources/personas/lead/skills/` - the coordinator skills shipped inside the `lead` persona; `examples/` - the starter team; `wiki/` - documentation.
- Add a test for every behavior change. Frontmatter, roster containment, conversation privacy, and worker lifecycle changes need explicit cases.
- Keep the extension inert outside a session: no servers, timers, or handles before `session_start`.
- Read project and session files as inputs; never create `.pi/` state or mutate user configuration.
- Keep shipped content portable: no host paths, OS-specific shell assumptions, usernames, secrets, or tokens.

## Pull Requests

- One focused change per pull request, with the verification you ran in the description.
- Do not commit `dist/` or other generated output; the build runs in CI.
- Update `README.md`, `wiki/`, or `CHANGELOG.md` when behavior or usage changes.

## License

MIT. By contributing you agree that your contributions are licensed under the same terms.
