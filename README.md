> *Architected and directed by Human Intelligence, **implemented by AI**.*

# pi-extensions Codebase

This directory is the single codebase submodule: it holds the application source, the domain packages and the native toolchain.

## Packages

| Package | What it is |
|--------------|--------------------------------------------------------------------------------------------------------------------------------------------|
| `pi-sidekick/` | `pi-sidekick`, a thin VS Code sidebar for managing Pi sessions, child runs, packages, and configuration files. |
| `team/` | `team` (npm `pi-team`), a unified specialist agent library (`.agents/`), background RPC worker spawner, and in-memory MCP discussion hub for Pi. |

## Working here

Everything runs through `bun`, from this directory:

- `bun run --cwd team check` runs format, lint, unit tests, and build for `pi-team`.
- `bun scripts/check.ts` runs the six-slot module gate across every package; add `--quick` to skip the clean-clone sandbox and the headless smoke test.

## Documentation

- [Module wiki](wiki/index.md) walks from install to internals.
- [pi-team internals](team/wiki/index.md) covers specialist frontmatter metadata, the unified `team` MCP server, and RPC worker lifecycle.

## Support the Tools That Make This Possible

Support the upstream open-source ecosystem via thanks.dev, and see root `CONTRIBUTING.md` and `DEPENDENCIES.md` once published for contribution and dependency funding details.
