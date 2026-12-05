import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerMessengerCommand } from "./commands.ts";
import { MessengerController } from "./hooks.ts";
import { registerMessengerRenderers } from "./ui.ts";

export default function messengerExtension(pi: ExtensionAPI): void {
  // Register only lightweight metadata/handlers in factory; defer daemon & socket startup to session_start.
  pi.registerFlag("messenger-agent", {
    description: "Agent handle slug for pi-messenger (alternative to --agent or PI_AGENT_SLUG)",
    type: "string",
  });

  const controller = new MessengerController(pi);
  registerMessengerRenderers(pi);
  registerMessengerCommand(pi, controller);

  pi.on("session_start", async (_event, ctx) => {
    await controller.onSessionStart(ctx);
  });

  pi.on("input", async (event) => {
    if (event.source !== "extension") {
      controller.onHumanInput();
    }
  });

  pi.on("before_agent_start", async (event) => {
    if (event.messageType === "user") {
      controller.onHumanInput();
    }
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    return controller.onAgentBeforeSettle(event.entries, ctx);
  });

  pi.on("agent_settled", async (event, ctx) => {
    controller.onAgentSettled(event.aborted, ctx);
  });

  pi.events.on("agent:identity", (payload) => {
    const handle = (payload as { handle?: unknown } | undefined)?.handle;
    if (typeof handle === "string") {
      void controller.onExternalIdentity(handle);
    }
  });

  pi.events.on("messenger:member-add", (payload) => {
    controller.handleMemberAdd(
      payload as {
        readonly members: readonly { readonly handle: string; readonly sessionId: string }[];
        done?: Promise<{ readonly ok: true } | { readonly ok: false; readonly error: string }>;
      },
    );
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    await controller.onSessionShutdown(ctx);
  });
}
