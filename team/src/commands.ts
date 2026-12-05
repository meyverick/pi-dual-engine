import { rmSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { TeamController } from "./controller.ts";
import { discoverProjectAgents, resolveAgentResult } from "./roster.ts";
import { createLinkedSessionFile } from "./sessions.ts";
import { TEAM_AGENT_ENTRY_TYPE } from "./state.ts";

export type MemberAddPayload = {
  readonly members: readonly { readonly handle: string; readonly sessionId: string }[];
  done?: Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
};

export function registerAgentCommand(pi: ExtensionAPI, controller: TeamController): void {
  async function handleAdd(slugs: string[], ctx: ExtensionCommandContext): Promise<void> {
    const notify = (message: string, type: "info" | "error") => {
      if (ctx.hasUI) ctx.ui.notify(message, type);
      else console[type === "error" ? "error" : "log"](message);
    };
    if (slugs.length === 0) {
      notify("Usage: /agent add <slug> [<slug> ...] — create unstarted teammate sessions.", "error");
      return;
    }
    if (!controller.activeAgent) {
      notify(
        "/agent add requires an active agent. Start or switch to one first with /agent <slug>.",
        "error",
      );
      return;
    }
    const currentFile = ctx.sessionManager.getSessionFile();
    if (!currentFile) {
      notify("/agent add requires a persisted session. It cannot run with --no-session.", "error");
      return;
    }
    for (const slug of slugs) {
      const checked = resolveAgentResult(ctx.cwd, slug);
      if (!checked.ok) {
        const available = discoverProjectAgents(ctx.cwd);
        const list = available.length > 0 ? available.map((s) => `@${s}`).join(", ") : "(none)";
        notify(
          checked.reason === "invalid_frontmatter"
            ? `Invalid AGENTS.md frontmatter for agent "${slug}": ${checked.errors.join("; ")}`
            : `Unknown agent "${slug}". Available agents: ${list}`,
          "error",
        );
        return;
      }
    }

    const created: { file: string; sessionId: string }[] = [];
    try {
      for (const slug of slugs) {
        created.push(
          createLinkedSessionFile({
            cwd: ctx.cwd,
            sessionDir: ctx.sessionManager.getSessionDir(),
            parentSessionFile: currentFile,
            slug: slug.toLowerCase(),
          }),
        );
      }
    } catch (error) {
      for (const c of created) rmSync(c.file, { force: true });
      notify(
        `Failed to create linked session: ${error instanceof Error ? error.message : String(error)}`,
        "error",
      );
      return;
    }

    const payload: {
      readonly members: readonly { readonly handle: string; readonly sessionId: string }[];
      done?: Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
    } = { members: created.map((c, i) => ({ handle: slugs[i] as string, sessionId: c.sessionId })) };
    pi.events.emit("messenger:member-add", payload);
    if (payload.done === undefined) {
      notify(
        created
          .map(
            (c) => `Created @${slugs[created.indexOf(c)]} as ${c.file}; resume with: pi --session ${c.file}`,
          )
          .join("\n") + "\n(Messenger is not loaded, so no team was formed — persona-only children.)",
        "info",
      );
      return;
    }
    const bound = await payload.done;
    if (!bound.ok) {
      for (const c of created) rmSync(c.file, { force: true });
      notify(`Could not link teammates: ${bound.error}`, "error");
      return;
    }
    notify(
      created
        .map((c) => `Created @${slugs[created.indexOf(c)]} as ${c.file}; resume with: pi --session ${c.file}`)
        .join("\n") + "\nTeammates are linked to this session's team.",
      "info",
    );
  }

  pi.registerCommand("agent", {
    description:
      "Inspect or switch active project agent persona (/agent, /agent <slug>, /agent off, /agent add <slug...>)",
    getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
      const trimmed = prefix.trim().toLowerCase();
      const cwd = controller.sessionCwd ?? process.cwd();
      const candidates = ["off", "add", ...discoverProjectAgents(cwd)];
      const items = candidates
        .filter((item) => item.startsWith(trimmed))
        .map((value) => ({
          value,
          label: value,
          description:
            value === "off"
              ? "Clear active agent persona"
              : value === "add"
                ? "Create teammate sessions"
                : "Switch to agent persona",
        }));
      return items.length > 0 ? items : null;
    },
    async handler(args, ctx) {
      const arg = args.trim();
      if (!arg) {
        const available = discoverProjectAgents(ctx.cwd);
        const active = controller.activeAgent;
        const lines = [
          active
            ? `Active agent: @${active.slug} (AGENTS.md${active.skillsDir ? ", skills/" : ""})`
            : "Active agent: (none)",
          `Project agents: ${available.length > 0 ? available.map((s) => `@${s}`).join(", ") : "(none in ./.agents/)"}`,
        ];
        if (ctx.hasUI) {
          ctx.ui.notify(lines.join("\n"), "info");
        } else {
          console.log(lines.join("\n"));
        }
        return;
      }

      if (arg.toLowerCase() === "off") {
        pi.appendEntry(TEAM_AGENT_ENTRY_TYPE, { slug: null });
        if (ctx.hasUI) {
          ctx.ui.notify("Cleared agent persona. Reloading session...", "info");
        }
        await ctx.reload();
        return;
      }

      const [sub, ...rest] = arg.split(/\s+/);
      if (sub?.toLowerCase() === "add") {
        await handleAdd(rest, ctx);
        return;
      }

      const result = resolveAgentResult(ctx.cwd, arg);
      if (!result.ok) {
        let message: string;
        if (result.reason === "invalid_frontmatter") {
          message = `Invalid AGENTS.md frontmatter for agent "${arg}": ${result.errors.join("; ")}`;
        } else {
          const available = discoverProjectAgents(ctx.cwd);
          const list = available.length > 0 ? available.map((s) => `@${s}`).join(", ") : "(none)";
          message = `Unknown agent "${arg}". Available agents: ${list}`;
        }
        if (ctx.hasUI) {
          ctx.ui.notify(message, "error");
        } else {
          console.error(message);
        }
        return;
      }

      const persona = result.persona;
      pi.appendEntry(TEAM_AGENT_ENTRY_TYPE, { slug: persona.slug });
      pi.events.emit("agent:identity", { handle: persona.slug });
      if (ctx.hasUI) {
        ctx.ui.notify(`Switching to @${persona.slug}. Reloading session...`, "info");
      }
      await ctx.reload();
      return;
    },
  });
}
