import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import type { MessengerController } from "./hooks.ts";
import { IDENTITY_ENTRY_TYPE } from "./identity.ts";
import { normalizeSlug } from "./project.ts";

function renderStatusLines(status: {
  readonly self: string;
  readonly canonicalCwd: string;
  readonly agents: readonly { handle: string; status: string; source: string }[];
  readonly threads: readonly {
    slug: string;
    status: string;
    unreadCount: number;
    participants: readonly string[];
  }[];
  readonly unreadTotal: number;
}): string[] {
  const lines = [
    `Messenger @${status.self} (${status.unreadTotal} unread) — ${status.canonicalCwd}`,
    "",
    "Agents:",
    ...(status.agents.length > 0
      ? status.agents.map(
          (a) => `  @${a.handle} [${a.status}] (${a.source})${a.handle === status.self ? " <- you" : ""}`,
        )
      : ["  (none)"]),
    "",
    "Threads:",
    ...(status.threads.length > 0
      ? status.threads.map(
          (t) =>
            `  #${t.slug} [${t.status}] ${t.unreadCount} unread — ${t.participants.map((p) => `@${p}`).join(", ")}`,
        )
      : ["  (none)"]),
  ];
  return lines;
}

async function showLines(ctx: ExtensionCommandContext, title: string, lines: string[]): Promise<void> {
  if (!ctx.hasUI) {
    console.log(lines.join("\n"));
    return;
  }
  if (ctx.mode === "tui") {
    await ctx.ui.custom<void>(
      (_tui, theme, keybindings, done) => ({
        render(width: number): string[] {
          const header = truncateToWidth(theme.fg("accent", theme.bold(title)), width);
          const body = lines.map((l) => truncateToWidth(l, width));
          const footer = truncateToWidth(theme.fg("dim", "Press Enter or Escape to close"), width);
          return [header, "", ...body, "", footer];
        },
        handleInput(data: string): void {
          if (
            keybindings.matches(data, "tui.select.confirm") ||
            keybindings.matches(data, "tui.select.cancel")
          ) {
            done();
          }
        },
        invalidate() {},
      }),
      { overlay: true, overlayOptions: { width: "80%", margin: 1 } },
    );
    return;
  }
  ctx.ui.notify(lines.join("\n"), "info");
}

export function registerMessengerCommand(pi: ExtensionAPI, controller: MessengerController): void {
  pi.registerCommand("messenger", {
    description:
      "Inspect messenger peers/threads (/messenger, /messenger as <slug>, /messenger thread <slug>)",
    handler: async (args, ctx) => {
      const client = controller.client;
      if (!client) {
        if (ctx.hasUI) ctx.ui.notify("Messenger is not connected in this session.", "warning");
        return;
      }

      const tokens = args.trim().split(/\s+/).filter(Boolean);
      const sub = tokens[0]?.toLowerCase();

      if (sub === "as") {
        const rawSlug = tokens[1];
        const normalized = rawSlug ? normalizeSlug(rawSlug) : undefined;
        if (!normalized) {
          if (ctx.hasUI) ctx.ui.notify("Usage: /messenger as <agent-slug>", "error");
          return;
        }
        const renamed = await controller.renameHandle(normalized, ctx);
        if (!renamed.ok) {
          if (ctx.hasUI) ctx.ui.notify(renamed.error, "error");
          return;
        }
        pi.appendEntry(IDENTITY_ENTRY_TYPE, { handle: renamed.handle });
        if (ctx.hasUI) {
          ctx.ui.notify(`Messenger identity set to @${renamed.handle}`, "info");
        }
        await controller.checkOfflineUnread(ctx);
        return;
      }

      if (sub === "thread") {
        const slug = tokens[1]?.replace(/^#/, "");
        if (!slug) {
          if (ctx.hasUI) ctx.ui.notify("Usage: /messenger thread <slug>", "error");
          return;
        }
        try {
          const { thread, messages } = await client.inspectThread(slug);
          const lines = [
            `#${thread.slug} [${thread.status}] — participants: ${thread.participants.map((p) => `@${p}`).join(", ")}`,
            "",
            ...(messages.length > 0
              ? messages.map((m) => `[#${m.id}] @${m.sender} (${m.timestamp}): ${m.body}`)
              : ["(no messages)"]),
          ];
          await showLines(ctx, `Thread #${thread.slug}`, lines);
        } catch (error) {
          if (ctx.hasUI) {
            ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
          }
        }
        return;
      }

      const status = await client.getStatus();
      const lines = renderStatusLines(status);
      if (ctx.mode === "tui") {
        await showLines(ctx, "Messenger Status", lines);
      } else if (ctx.hasUI) {
        ctx.ui.notify(lines.join("\n"), "info");
      } else {
        console.log(lines.join("\n"));
      }
    },
  });
}
