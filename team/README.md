> *Architected and directed by Human Intelligence, **implemented by AI**.*

# pi-team

Unified project-local specialist agent library, background worker spawner, and in-memory team discussion hub for Pi. Start a normal Pi session, plan your work, and let your main agent spin up specialist teammates from your repository's `.agents` library, coordinate tasks with them asynchronously over one MCP server, and shut them down cleanly when the job is done.

## Why It Matters

Complex software tasks rarely fit one monolithic prompt, yet opening and babysitting multiple separate terminal windows breaks flow. `pi-team` turns `.agents` into a reusable catalog of project specialists—each with its own role, optional model and reasoning level, and domain skills—managed directly by your everyday Pi session with zero background daemons or hidden runtime state.

## What It Gives You

- **Zero-Ceremony Main Session**: Start Pi normally with no special startup flags. Every session hosts its own private, isolated team hub automatically.
- **Role-Tuned Specialist Library**: Each `.agents` folder defines a specialist's name, peer-routing role description, optional model and thinking effort metadata, and dedicated skills without exposing private prompt bodies to other agents.
- **One Unified MCP Server**: A single `team` MCP server handles specialist discovery, main-only worker spawning and despawning, and lean asynchronous conversations between your main session and any active specialists.
- **Clean Lifecycle & Inspectable History**: Spawned specialists run as headless child sessions linked to your main session so transcripts remain inspectable, and every worker disposes itself automatically when despawned or when Pi exits.
- **Live Foreground Visibility**: Watch active workers, unread counts, and readable chat cards directly in the Pi interface, or inspect conversations and stop workers anytime with the interactive team command.
- **Lead Coordinator & Managed Suite**: Start a coordinating session with `pi --lead` to run as `@lead` (reachable also as `@main`). Materializes the `lead` persona, including its `team-apply`, `team-authoring`, `team-staffing`, and `team-tasking` coordinator skills, into your project's `./.agents/lead/` on every trusted main session; only `--lead` sessions discover those skills. Managed folders are package-owned and reset to package source at session start, discarding local edits with a notice; a customized skill belongs under a different name. The suite survives uninstall. A copy-ready `delivery-team` example lives in `examples/delivery-team/README.md`.

## Explore the Documentation

- [Architecture, frontmatter schema, MCP tools, and internals](wiki/index.md)
- [Starter delivery-team example](examples/delivery-team/README.md)

## Support the Tools That Make This Possible

Support the upstream open-source ecosystem via [thanks.dev](https://thanks.dev). See [`CONTRIBUTING.md`](CONTRIBUTING.md) for development setup and [`DEPENDENCIES.md`](DEPENDENCIES.md) for the dependency inventory.
