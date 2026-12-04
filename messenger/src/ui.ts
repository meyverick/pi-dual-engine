import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { PendingNudgeItem } from "./types.ts";

export const NUDGE_CUSTOM_TYPE = "messenger-nudge";

export function formatNudgeText(items: readonly PendingNudgeItem[]): string {
  const summary = items
    .map((item) => {
      const senders = item.senders.map((s) => `@${s}`).join(", ");
      return `#${item.thread} (${item.unreadCount} unread from ${senders})`;
    })
    .join("; ");
  return `[messenger] New messages in ${summary}. Use read_thread to read and respond if needed.`;
}

export function updateFooterStatus(
  ctx: Pick<ExtensionContext, "hasUI" | "ui">,
  state: { readonly handle?: string; readonly onlinePeers: number; readonly unreadTotal: number } | undefined,
): void {
  if (!ctx.hasUI) return;
  if (!state?.handle) {
    ctx.ui.setStatus("messenger", undefined);
    return;
  }
  ctx.ui.setStatus(
    "messenger",
    `messenger: @${state.handle} | ${state.onlinePeers} online | ${state.unreadTotal} unread`,
  );
}

export function notifyBusyToast(
  ctx: Pick<ExtensionContext, "hasUI" | "ui">,
  thread: string,
  sender: string,
): void {
  if (!ctx.hasUI) return;
  ctx.ui.notify(`New message in #${thread} from @${sender}`, "info");
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function expandHint(context: unknown): string {
  const hint = (context as { keyHint?: (id: string, desc: string) => string }).keyHint;
  return hint ? hint("app.tools.expand", "to expand") : "Ctrl+O to expand";
}

function extractResultText(result: {
  readonly content?: readonly { type?: string; text?: string }[];
}): string {
  if (!Array.isArray(result.content)) return "";
  return result.content
    .filter((part) => part.type === "text" && typeof part.text === "string")
    .map((part) => part.text ?? "")
    .join("\n");
}

export function registerMessengerRenderers(pi: ExtensionAPI): void {
  pi.registerMessageRenderer<{ items?: readonly PendingNudgeItem[] }>(
    NUDGE_CUSTOM_TYPE,
    (message, options, theme) => {
      const content =
        typeof message.content === "string" ? message.content : formatNudgeText(message.details?.items ?? []);
      const line = `${theme.fg("accent", theme.bold("messenger"))} ${theme.fg("muted", content.replace(/^\[messenger\]\s*/, ""))}`;
      return new Text(line, options.outputPad, 0);
    },
  );

  pi.registerToolRenderer((toolName, next) => {
    const match = /^mcp__messenger__(.+)$/.exec(toolName);
    if (!match) return next();
    const shortName = match[1] ?? toolName;

    return {
      renderCall(args, theme, context) {
        const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
        const input = asRecord(args);
        let label = theme.fg("toolTitle", theme.bold(`messenger:${shortName} `));

        if (shortName === "create_thread") {
          const participants = Array.isArray(input.participants)
            ? input.participants.map((p) => `@${String(p)}`).join(", ")
            : "";
          label += theme.fg("accent", `#${String(input.topic ?? "")}`);
          if (participants) label += ` ${theme.fg("muted", `-> ${participants}`)}`;
        } else if (shortName === "send_message") {
          label += theme.fg("accent", `#${String(input.thread ?? "").replace(/^#/, "")}`);
        } else if (shortName === "read_thread") {
          label += theme.fg("accent", `read #${String(input.thread ?? "").replace(/^#/, "")}`);
        } else if (shortName === "add_participants") {
          const participants = Array.isArray(input.participants)
            ? input.participants.map((p) => `@${String(p)}`).join(", ")
            : "";
          label += `${theme.fg("accent", `#${String(input.thread ?? "").replace(/^#/, "")}`)} ${theme.fg("muted", `+ ${participants}`)}`;
        } else if (shortName === "resolve_thread") {
          label += theme.fg("accent", `resolve #${String(input.thread ?? "").replace(/^#/, "")}`);
        } else {
          label += theme.fg("muted", shortName);
        }

        text.setText(label);
        return text;
      },

      renderResult(result, { expanded, isPartial }, theme, context) {
        if (isPartial) {
          return new Text(theme.fg("warning", "Sending..."), 0, 0);
        }
        const rawText = extractResultText(result);
        const structured = asRecord((result as { structuredContent?: unknown }).structuredContent);

        if (shortName === "send_message" || shortName === "create_thread") {
          const msg = asRecord(structured.message);
          const body = typeof msg.body === "string" ? msg.body : rawText;
          const sender = typeof msg.sender === "string" ? `@${msg.sender}` : "";
          const thread = typeof structured.thread === "string" ? `#${structured.thread}` : "";
          const header = theme.fg("success", `${sender}${thread ? ` -> ${thread}` : ""}: `);
          const preview = !expanded && body.length > 160 ? `${body.slice(0, 157)}...` : body;
          let out = `${header}${preview}`;
          if (!expanded && body.length > 160) {
            out += ` (${expandHint(context)})`;
          }
          return new Text(out, 0, 0);
        }

        if (shortName === "read_thread") {
          const messages = Array.isArray(structured.messages)
            ? (structured.messages as Record<string, unknown>[])
            : [];
          if (messages.length === 0) {
            return new Text(theme.fg("dim", rawText || "No new messages."), 0, 0);
          }
          const shown = expanded ? messages : messages.slice(-4);
          const lines = shown.map((m) => {
            const sender = `@${String(m.sender ?? "?")}`;
            const body = String(m.body ?? "");
            const compact = !expanded && body.length > 140 ? `${body.slice(0, 137)}...` : body;
            return `${theme.fg("accent", sender)}: ${compact}`;
          });
          if (!expanded && messages.length > shown.length) {
            lines.unshift(
              theme.fg("dim", `... ${messages.length - shown.length} earlier (${expandHint(context)})`),
            );
          }
          return new Text(lines.join("\n"), 0, 0);
        }

        const lines = rawText.split("\n");
        if (!expanded && lines.length > 5) {
          const summary = `${lines.slice(0, 5).join("\n")}\n${theme.fg("dim", `... (${expandHint(context)})`)}`;
          return new Text(summary, 0, 0);
        }
        return new Text(rawText || theme.fg("success", "ok"), 0, 0);
      },
    };
  });
}
