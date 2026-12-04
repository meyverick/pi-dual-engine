> *Architected and directed by Human Intelligence, **implemented by AI**.*

# pi-extensions Codebase

This directory is the single codebase submodule: it holds the application source, the domain packages and the native toolchain.

## Packages

| Package      | What it is                                                                                                                                 |
|--------------|--------------------------------------------------------------------------------------------------------------------------------------------|
| `messenger/`   | `messenger` (npm `pi-messenger`), a TypeScript pi extension and shared loopback MCP daemon for project-scoped inter-agent discussions. |
| `team/`        | `team` (npm `pi-team`), a minimal project-local agent persona loader (`--agent <slug>`) stacking `./.agents/<slug>/AGENTS.md` and `skills/`. |

## Why it exists

Caveman and Headroom both compress agent context and both recover originals by handle. Run side by side without a coordinator they expose two retrieval tools, own two unrelated stores, and compete for the same bytes and port. `dual-engine` makes exactly one engine own any given byte, keeps a single model-visible recovery tool, and degrades honestly when one engine is missing.

## Working here

Everything runs through `bun`, from this directory:

- `bun run --cwd messenger check` runs format, lint, unit tests, and build.
- `bun run --cwd team check` runs format, lint, unit tests, and build.
- `bun scripts/check.ts` runs the six-slot gate; add `--quick` to skip the clean-clone sandbox and the headless smoke test.

## Documentation

- [Module wiki](wiki/index.md) walks from install to internals.
