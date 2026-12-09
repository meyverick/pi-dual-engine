import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { PendingNudgeItem } from "./conversations.ts";
import { formatTeamFooterStatus, formatTeamNudgeText, TEAM_NUDGE_CUSTOM_TYPE } from "./hooks.ts";

export { TEAM_NUDGE_CUSTOM_TYPE, formatTeamFooterStatus, formatTeamNudgeText };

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

export function registerTeamRenderers(pi: ExtensionAPI): void {
  pi.registerMessageRenderer<{ items?: readonly PendingNudgeItem[] }>(
    TEAM_NUDGE_CUSTOM_TYPE,
    (message, options, theme) => {
      const content =
        typeof message.content === "string"
          ? message.content
          : formatTeamNudgeText(message.details?.items ?? []);
      const line = `${theme.fg("accent", theme.bold("team"))} ${theme.fg("muted", content.replace(/^\[team\]\s*/, ""))}`;
      return new Text(line, options.outputPad, 0);
    },
  );

  pi.registerToolRenderer((toolName, next) => {
    const match = /^mcp__team__(.+)$/.exec(toolName);
    if (!match) return next();
    const shortName = match[1] ?? toolName;

    return {
      renderCall(args, theme, context) {
        const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
        const input = asRecord(args);
        let label = theme.fg("toolTitle", theme.bold(`team:${shortName} `));

        if (shortName === "spawn_agent") {
          label += theme.fg("accent", `@${String(input.slug ?? "").replace(/^@/, "")}`);
        } else if (shortName === "despawn_agent") {
          label += theme.fg("warning", `@${String(input.handle ?? "").replace(/^@/, "")}`);
        } else if (shortName === "send_message") {
          const toList = Array.isArray(input.to)
            ? input.to.map((p) => `@${String(p).replace(/^@/, "")}`).join(", ")
            : "";
          const topic =
            typeof input.topic === "string" && input.topic.trim() ? `#${input.topic.replace(/^#/, "")}` : "";
          label += `${theme.fg("accent", toList || "peers")}${topic ? ` ${theme.fg("muted", `(${topic})`)}` : ""}`;
        } else if (shortName === "read_messages") {
          const conv =
            typeof input.conversation === "string" && input.conversation.trim()
              ? `#${input.conversation.replace(/^#/, "")}`
              : "inbox";
          label += theme.fg("accent", conv);
        } else if (shortName === "get_agent_profile") {
          label += theme.fg("accent", `@${String(input.slug ?? "").replace(/^@/, "")}`);
        } else if (shortName === "get_action_log") {
          const agent =
            typeof input.agent === "string" && input.agent.trim()
              ? `@${input.agent.trim().replace(/^@/, "")}`
              : "all";
          const limit =
            typeof input.limit === "number" && Number.isFinite(input.limit) ? ` (last ${input.limit})` : "";
          label += `${theme.fg("accent", agent)}${limit ? theme.fg("muted", limit) : ""}`;
        } else {
          label += theme.fg("muted", shortName);
        }

        text.setText(label);
        return text;
      },

      renderResult(result, { expanded, isPartial }, theme, context) {
        if (isPartial) {
          const verb =
            shortName === "spawn_agent"
              ? "Spawning..."
              : shortName === "despawn_agent"
                ? "Stopping..."
                : "Working...";
          return new Text(theme.fg("warning", verb), 0, 0);
        }

        const rawText = extractResultText(result);
        const isErr = Boolean((result as { isError?: unknown }).isError);
        if (isErr) {
          return new Text(theme.fg("error", rawText || "Tool error"), 0, 0);
        }

        const structured = asRecord((result as { structuredContent?: unknown }).structuredContent);

        if (shortName === "spawn_agent") {
          const handle = typeof structured.handle === "string" ? `@${structured.handle}` : "";
          const model = typeof structured.model === "string" ? structured.model : "";
          const thinking = typeof structured.thinking === "string" ? structured.thinking : "";
          const meta = [model, thinking].filter(Boolean).join(":");
          return new Text(
            `${theme.fg("success", `Spawned ${handle}`)}${meta ? ` ${theme.fg("muted", `[${meta}]`)}` : ""}`,
            0,
            0,
          );
        }

        if (shortName === "despawn_agent") {
          const handle = typeof structured.handle === "string" ? `@${structured.handle}` : "";
          return new Text(theme.fg("muted", `Despawned ${handle}`), 0, 0);
        }

        if (shortName === "send_message") {
          const msg = asRecord(structured.message);
          const body = typeof msg.body === "string" ? msg.body : rawText;
          const sender = typeof msg.sender === "string" ? `@${msg.sender}` : "";
          const conv = typeof structured.conversation === "string" ? `#${structured.conversation}` : "";
          const header = theme.fg("success", `${sender}${conv ? ` -> ${conv}` : ""}: `);
          const preview = !expanded && body.length > 160 ? `${body.slice(0, 157)}...` : body;
          let out = `${header}${preview}`;
          if (!expanded && body.length > 160) {
            out += ` (${expandHint(context)})`;
          }
          return new Text(out, 0, 0);
        }

        if (shortName === "read_messages") {
          if (Array.isArray(structured.messages)) {
            const messages = structured.messages as Record<string, unknown>[];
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
        }

        if (shortName === "get_action_log") {
          const lines = rawText.split("\n").filter((line) => line.length > 0);
          if (lines.length === 0) {
            return new Text(theme.fg("dim", "No recorded team actions yet."), 0, 0);
          }
          if (!expanded && lines.length > 5) {
            const shown = lines.slice(-5);
            const summary = `${theme.fg("dim", `... ${lines.length - shown.length} earlier (${expandHint(context)})`)}\n${shown.join("\n")}`;
            return new Text(summary, 0, 0);
          }
          return new Text(rawText, 0, 0);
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
