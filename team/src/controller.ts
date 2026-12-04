import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BeforeAgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  ResourcesDiscoverResult,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import { parseAndValidateAgentFrontmatter } from "./frontmatter.ts";
import { type AgentPersona, discoverProjectAgents, resolveAgentResult } from "./roster.ts";
import { resolveTargetSlug } from "./state.ts";

export type TeamControllerDeps = {
  readonly writeStderr?: (text: string) => void;
  readonly exitProcess?: (code: number) => void;
  readonly mcpEntryPath?: string;
};

function resolveDefaultMcpEntryPath(): string {
  const dir = dirname(fileURLToPath(import.meta.url));
  const sibling = join(dir, "mcp.js");
  if (existsSync(sibling)) return sibling;
  return join(dir, "..", "dist", "mcp.js");
}

export class TeamController {
  private readonly pi: ExtensionAPI;
  private readonly writeStderr: (text: string) => void;
  private readonly exitProcess: (code: number) => void;
  private readonly mcpEntryPath: string;

  activeAgent: AgentPersona | undefined;
  sessionCwd: string | undefined;
  private startupFailed = false;
  private missingWarned = false;
  private mcpRegistered = false;

  constructor(pi: ExtensionAPI, deps: TeamControllerDeps = {}) {
    this.pi = pi;
    this.writeStderr = deps.writeStderr ?? ((text) => process.stderr.write(text));
    this.exitProcess = deps.exitProcess ?? ((code) => process.exit(code));
    this.mcpEntryPath = deps.mcpEntryPath ?? resolveDefaultMcpEntryPath();
  }

  private registerTeamMcpServer(cwd: string, activeSlug?: string): void {
    const args = [this.mcpEntryPath, cwd, ...(activeSlug ? ["--self", activeSlug] : [])];
    this.pi.registerMcpServer?.("team", {
      command: process.execPath,
      args,
      exposure: "direct",
    });
    this.mcpRegistered = true;
  }

  onSessionStart(event: Pick<SessionStartEvent, "reason">, ctx: ExtensionContext): void {
    this.activeAgent = undefined;
    this.sessionCwd = ctx.cwd;
    this.startupFailed = false;
    this.missingWarned = false;
    this.mcpRegistered = false;

    const resolution = resolveTargetSlug({
      reason: event.reason,
      flagValue: this.pi.getFlag("agent"),
      branchEntries: ctx.sessionManager.getBranch(),
    });

    if (resolution.slug === null) {
      if (ctx.hasUI) {
        ctx.ui.setStatus("team", undefined);
        if (resolution.source === "persisted") {
          ctx.ui.setTitle(`pi - ${basename(ctx.cwd)}`);
        }
      }
      this.registerTeamMcpServer(ctx.cwd);
      return;
    }

    const result = resolveAgentResult(ctx.cwd, resolution.slug);
    if (!result.ok) {
      if (resolution.source === "cli") {
        this.startupFailed = true;
        let message: string;
        if (result.reason === "invalid_frontmatter") {
          message = `Invalid AGENTS.md frontmatter for agent "${resolution.slug}" in ${ctx.cwd}: ${result.errors.join("; ")}`;
        } else {
          const available = discoverProjectAgents(ctx.cwd);
          const list = available.length > 0 ? available.join(", ") : "(none found in ./.agents/)";
          message = `Unknown agent "${resolution.slug}" in ${ctx.cwd}. Available agents: ${list}`;
        }
        this.writeStderr(`${message}\n`);
        process.exitCode = 1;
        if (ctx.mode === "print" || ctx.mode === "json") {
          this.exitProcess(1);
        } else {
          if (ctx.hasUI) ctx.ui.notify(message, "error");
          ctx.shutdown();
        }
        return;
      }

      if (ctx.hasUI) {
        const warning =
          result.reason === "invalid_frontmatter"
            ? `Persisted agent "@${resolution.slug}" has invalid AGENTS.md frontmatter (${result.errors.join("; ")}); running without persona.`
            : `Persisted agent "@${resolution.slug}" was not found in ./.agents/; running without persona.`;
        ctx.ui.notify(warning, "warning");
        ctx.ui.setStatus("team", undefined);
      }
      this.registerTeamMcpServer(ctx.cwd);
      return;
    }

    const persona = result.persona;
    this.activeAgent = persona;
    this.pi.events.emit("agent:identity", { handle: persona.slug });

    if (ctx.hasUI) {
      ctx.ui.setStatus("team", `@${persona.slug}`);
      ctx.ui.setTitle(`pi (@${persona.slug}) - ${basename(ctx.cwd)}`);
      if (persona.skillsDir && !ctx.isProjectTrusted()) {
        ctx.ui.notify(
          `Agent "@${persona.slug}" has skills/ but this project is not trusted; agent skills were not loaded.`,
          "info",
        );
      }
    }

    this.registerTeamMcpServer(ctx.cwd, persona.slug);
  }

  onResourcesDiscover(ctx: ExtensionContext): ResourcesDiscoverResult | undefined {
    if (this.startupFailed || !this.activeAgent?.skillsDir) return undefined;
    if (!ctx.isProjectTrusted()) return undefined;
    return {
      skillPaths: [this.activeAgent.skillsDir],
    };
  }

  onBeforeAgentStart(event: Pick<BeforeAgentStartEvent, "systemPromptOptions">, ctx: ExtensionContext): void {
    if (this.startupFailed || !this.activeAgent) return;
    const agentsFile = this.activeAgent.agentsFile;
    const contextFiles = event.systemPromptOptions.contextFiles;
    if (contextFiles.some((file) => file.path === agentsFile)) return;

    try {
      const rawContent = readFileSync(agentsFile, "utf8");
      const parsed = parseAndValidateAgentFrontmatter(rawContent);
      if (!parsed.ok) {
        if (!this.missingWarned && ctx.hasUI) {
          this.missingWarned = true;
          ctx.ui.notify(
            `Invalid AGENTS.md frontmatter in ${agentsFile}: ${parsed.errors.join("; ")}`,
            "warning",
          );
        }
        return;
      }
      contextFiles.push({ path: agentsFile, content: parsed.body });
    } catch (error) {
      if (!this.missingWarned && ctx.hasUI) {
        this.missingWarned = true;
        ctx.ui.notify(
          `Failed to read ${agentsFile}: ${error instanceof Error ? error.message : String(error)}`,
          "warning",
        );
      }
    }
  }

  onSessionShutdown(ctx: ExtensionContext): void {
    if (this.mcpRegistered) {
      this.pi.unregisterMcpServer?.("team");
      this.mcpRegistered = false;
    }
    if (ctx.hasUI) {
      ctx.ui.setStatus("team", undefined);
    }
    this.activeAgent = undefined;
  }
}
