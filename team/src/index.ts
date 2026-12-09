import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerTeamCommand } from "./commands.ts";
import { TeamRuntimeController } from "./hooks.ts";
import { registerTeamRenderers } from "./ui.ts";

export default function teamExtension(pi: ExtensionAPI): void {
  pi.registerFlag("lead", {
    description: "Run as the lead coordinator persona",
    type: "boolean",
    default: false,
  });

  const controller = new TeamRuntimeController(pi);

  if (!controller.isWorkerMode) {
    registerTeamRenderers(pi);
    registerTeamCommand(pi, controller);
  }

  pi.on("session_start", async (_event, ctx) => {
    await controller.onSessionStart(ctx);
  });

  pi.on("resources_discover", (_event, ctx) => {
    return controller.onResourcesDiscover(ctx);
  });

  pi.on("input", async (event) => {
    if (event.source !== "extension") {
      controller.onHumanInput();
    }
  });

  pi.on("before_agent_start", async (event, ctx) => {
    controller.onBeforeAgentStart(event, ctx);
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    return controller.onAgentBeforeSettle(event.entries, ctx);
  });

  pi.on("agent_settled", async (event, ctx) => {
    controller.onAgentSettled(event.aborted, ctx);
  });

  pi.on("tool_execution_start", (event) => {
    controller.onToolExecutionStart(event);
  });

  pi.on("tool_execution_end", (event) => {
    controller.onToolExecutionEnd(event);
  });

  pi.on("session_shutdown", async (_event, ctx) => {
    await controller.onSessionShutdown(ctx);
  });
}
