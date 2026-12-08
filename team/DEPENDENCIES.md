# Dependencies

Inventory of the direct dependencies of `@meyverick/pi-team`. The lockfile (`bun.lock`) is the authoritative resolved graph.

## Runtime

| Package | Role |
| --- | --- |
| `@modelcontextprotocol/sdk` | MCP server, tool registration, and Streamable HTTP transport |
| `yaml` | `AGENTS.md` frontmatter parsing |
| `zod` | Tool input schemas |

## Peer (provided by the Pi host)

| Package | Role |
| --- | --- |
| `@earendil-works/pi-coding-agent` | Extension API, hooks, and session context |
| `@earendil-works/pi-tui` | TUI types used by the `/team` view |
| `typebox` | Tool schema interop |

## Development

`@biomejs/biome` (format and lint), `typescript` (strict typecheck), `@types/node`, `@types/bun`, and the Pi packages above for local runs.

## Policy

- Add or update with `bun add` / `bun update`, and commit the resulting `bun.lock`.
- Run `bun run check` before any release.
- Funding: upstream projects are supported through [thanks.dev](https://thanks.dev); no per-package funding links are maintained here.
