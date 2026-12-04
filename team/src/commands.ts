import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import type { TeamController } from "./controller.ts";
import { discoverProjectAgents, resolveAgentResult } from "./roster.ts";
import { TEAM_AGENT_ENTRY_TYPE } from "./state.ts";

export function registerAgentCommand(pi: ExtensionAPI, controller: TeamController): void {
  pi.registerCommand("agent", {
    description: "Inspect or switch active project agent persona (/agent, /agent <slug>, /agent off)",
    getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
      const trimmed = prefix.trim().toLowerCase();
      const cwd = controller.sessionCwd ?? process.cwd();
      const candidates = ["off", ...discoverProjectAgents(cwd)];
      const items = candidates
        .filter((item) => item.startsWith(trimmed))
        .map((value) => ({
          value,
          label: value,
          description: value === "off" ? "Clear active agent persona" : "Switch to agent persona",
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
