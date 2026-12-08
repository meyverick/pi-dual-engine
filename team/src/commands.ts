import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { AutocompleteItem } from "@earendil-works/pi-tui";
import { ConversationStoreError } from "./conversations.ts";
import type { TeamRuntimeController } from "./hooks.ts";
import { resolveHandle, scanTeamRoster } from "./roster.ts";

export function registerTeamCommand(pi: ExtensionAPI, controller: TeamRuntimeController): void {
  pi.registerCommand("team", {
    description:
      "Inspect specialist catalog, spawned agents, and conversations (/team, /team chat <conversation>, /team despawn <handle>)",
    getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
      const trimmedLeft = prefix.replace(/^\s+/, "");
      const lower = trimmedLeft.toLowerCase();
      const hub = controller.hub;

      if (lower.startsWith("chat ")) {
        const partial = trimmedLeft.slice(5).trim().replace(/^#/, "").toLowerCase();
        const foregroundHandle = hub?.foregroundHandle ?? "main";
        const convs = hub?.conversations.inspectAllConversations(foregroundHandle) ?? [];
        const items = convs
          .filter((c) => c.conversation.startsWith(partial))
          .map((c) => ({
            value: `chat ${c.conversation}`,
            label: `chat #${c.conversation}`,
            description: `${c.messageCount} msg(s), ${c.unreadCount} unread`,
          }));
        return items.length > 0 ? items : null;
      }

      if (lower.startsWith("despawn ")) {
        const partial = trimmedLeft.slice(8).trim().replace(/^@/, "").toLowerCase();
        const running = hub?.workers.listReadySnapshots() ?? [];
        const items = running
          .filter((w) => w.handle.startsWith(partial))
          .map((w) => ({
            value: `despawn ${w.handle}`,
            label: `despawn @${w.handle}`,
            description: `Stop running specialist (${w.activity})`,
          }));
        return items.length > 0 ? items : null;
      }

      const subcommands: { value: string; description: string }[] = [
        { value: "chat", description: "View conversation history without advancing LLM cursors" },
        { value: "despawn", description: "Stop a running spawned specialist" },
      ];
      const items = subcommands
        .filter((s) => s.value.startsWith(lower))
        .map((s) => ({ value: s.value, label: s.value, description: s.description }));
      return items.length > 0 ? items : null;
    },

    async handler(args, ctx: ExtensionCommandContext) {
      const notify = (message: string, type: "info" | "error") => {
        if (ctx.hasUI) ctx.ui.notify(message, type);
        else console[type === "error" ? "error" : "log"](message);
      };

      const hub = controller.hub;
      if (!hub) {
        notify("Team hub is not running in this session.", "error");
        return;
      }

      const trimmed = args.trim();
      if (!trimmed) {
        const scan = scanTeamRoster(ctx.cwd);
        const liveMap = hub.listLiveAgents();
        const runningWorkers = hub.workers.listReadySnapshots();
        const convs = hub.conversations.inspectAllConversations(hub.foregroundHandle);

        const runningText =
          runningWorkers.length > 0
            ? runningWorkers.map((w) => `@${w.handle} [${w.activity}]`).join(", ")
            : "(none)";

        const catalogText =
          scan.agents.length > 0
            ? scan.agents
                .map((a) => {
                  const live = liveMap.get(a.slug);
                  return `@${a.slug} (${live ? `online/${live.activity}` : "not_spawned"})`;
                })
                .join(", ")
            : "(none in ./.agents/)";

        const convText =
          convs.length > 0
            ? convs
                .map((c) => `#${c.conversation} (${c.unreadCount} unread, ${c.messageCount} total)`)
                .join(", ")
            : "(none)";

        const lines = [
          `Spawned agents: ${runningText}`,
          `Catalog (./.agents/): ${catalogText}`,
          `Conversations: ${convText}`,
        ];

        if (scan.diagnostics.length > 0) {
          lines.push(
            `Diagnostics: ${scan.diagnostics.map((d) => `${d.slug} (${d.errors.join("; ")})`).join(", ")}`,
          );
        }

        notify(lines.join("\n"), "info");
        return;
      }

      const [sub, ...rest] = trimmed.split(/\s+/);
      const subLower = sub?.toLowerCase();

      if (subLower === "chat") {
        const target = rest.join(" ").trim();
        if (!target) {
          notify("Usage: /team chat <conversation>", "error");
          return;
        }
        try {
          const inspected = hub.conversations.inspectConversation(target);
          const header = `#${inspected.conversation} (${inspected.participants.map((p) => `@${p}`).join(", ")})`;
          const msgLines =
            inspected.messages.length > 0
              ? inspected.messages.map((m) => `[#${m.id}] @${m.sender}: ${m.body}`)
              : ["(no messages)"];
          notify([header, ...msgLines].join("\n"), "info");
        } catch (error) {
          const msg =
            error instanceof ConversationStoreError
              ? error.message
              : error instanceof Error
                ? error.message
                : String(error);
          notify(msg, "error");
        }
        return;
      }

      if (subLower === "despawn") {
        const rawHandle = rest[0]?.trim() ?? "";
        if (!rawHandle || rest.length > 1) {
          notify("Usage: /team despawn <handle>", "error");
          return;
        }
        const handle = resolveHandle(hub.foregroundHandle, rawHandle);
        if (handle === hub.foregroundHandle) {
          notify(`Cannot despawn @${handle}.`, "error");
          return;
        }
        if (!hub.workers.hasHandle(handle)) {
          notify(`Agent "@${handle}" is not currently spawned.`, "error");
          return;
        }
        try {
          await hub.workers.despawnWorker(handle);
          controller.refreshFooter(ctx);
          notify(`Despawned @${handle}.`, "info");
        } catch (error) {
          notify(error instanceof Error ? error.message : String(error), "error");
        }
        return;
      }

      notify("Usage: /team | /team chat <conversation> | /team despawn <handle>", "error");
    },
  });
}
