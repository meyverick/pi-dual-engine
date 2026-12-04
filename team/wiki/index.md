# pi-team Internals

1. **CLI Ownership:** Registers `--agent <slug>` via `pi.registerFlag("agent", { type: "string" })`.
2. **Strict Frontmatter Validation:** Parses YAML frontmatter (`name` and `description`) using `yaml` with BOM stripping and CRLF normalization (`src/frontmatter.ts`). Invalid files are skipped with diagnostics by `list_team()` and rejected by `pi --agent <slug>`, `/agent <slug>`, and `get_agent_profile(slug)`.
3. **Stacked `AGENTS.md` (Body Only):** On `before_agent_start`, reads `./.agents/<slug>/AGENTS.md`, strips the YAML frontmatter, and appends the body to `event.systemPromptOptions.contextFiles` after `~/.pi/agent/AGENTS.md` and workspace `./AGENTS.md`, deduplicating by path so Pi's prompt-cache diffing remains intact.
4. **Trust-Gated Skills:** On `resources_discover`, returns `{ skillPaths: ["./.agents/<slug>/skills"] }` only when that directory exists and `ctx.isProjectTrusted()` is `true`.
5. **Per-Session Stdio MCP Registration:** On `session_start` (after `--agent` validation succeeds, or when `--agent` is omitted), registers `pi.registerMcpServer("team", { command: process.execPath, args: [dist/mcp.js, ctx.cwd, ...(--self activeSlug)], exposure: "direct" })` without mutating `mcp.json`, and unregisters it on `session_shutdown`.
6. **Reload-Safe Switching:** `/agent <slug>` and `/agent off` persist a `team-agent` custom entry on the active branch before calling `ctx.reload()`, overriding Pi's preserved CLI flag across reloads and `--resume`.
7. **Bundled Package Skills:** `package.json` declares `"skills": ["./skills"]` under `"pi"`, exposing `skills/team-member-creation/SKILL.md` (`/skill:team-member-creation`) automatically when `modules/team` is loaded as a Pi package.
