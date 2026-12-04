import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { registerAgentCommand } from "./commands.ts";
import { TeamController } from "./controller.ts";

export default function teamExtension(pi: ExtensionAPI): void {
  pi.registerFlag("agent", {
    description: "Load project-local agent persona from ./.agents/<slug>/",
    type: "string",
  });

  const controller = new TeamController(pi);
  registerAgentCommand(pi, controller);

  pi.on("session_start", (event, ctx) => {
    controller.onSessionStart(event, ctx);
  });

  pi.on("resources_discover", (_event, ctx) => {
    return controller.onResourcesDiscover(ctx);
  });

  pi.on("before_agent_start", (event, ctx) => {
    controller.onBeforeAgentStart(event, ctx);
  });

  pi.on("session_shutdown", (_event, ctx) => {
    controller.onSessionShutdown(ctx);
  });
}
