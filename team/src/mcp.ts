import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { discoverAgentSkillSummaries, resolveAgentResult, scanTeamRoster } from "./roster.ts";

function formatErrorResult(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function registerMcpTool<TSchema extends z.ZodTypeAny>(
  server: McpServer,
  name: string,
  config: {
    readonly description: string;
    readonly inputSchema?: TSchema;
    readonly annotations?: { readonly readOnlyHint?: boolean };
  },
  handler: (args: z.infer<TSchema>) => Promise<CallToolResult>,
): void {
  // Isolate @modelcontextprotocol/sdk generic overload inference from zod@3.25 to prevent tsc OOM.
  const register = server.registerTool.bind(server) as unknown as (
    toolName: string,
    toolConfig: typeof config,
    cb: (args: z.infer<TSchema>) => Promise<CallToolResult>,
  ) => void;
  register(name, config, handler);
}

export function createTeamMcpServer(projectDir: string, selfSlug?: string): McpServer {
  const server = new McpServer(
    { name: "pi-team", version: "0.1.0" },
    {
      instructions:
        "Read-only project team roster and agent profile discovery from ./.agents/. " +
        "Use list_team to see available agents and roles, and get_agent_profile(slug) to inspect one agent's header and skill summaries.",
    },
  );

  registerMcpTool(
    server,
    "list_team",
    {
      description:
        "List every valid agent in ./.agents/ with { slug, name, role, skills, is_self } and any diagnostic warnings for invalid agents.",
      inputSchema: z.object({}).strict(),
      annotations: { readOnlyHint: true },
    },
    async () => {
      const scan = scanTeamRoster(projectDir);
      const agents = scan.agents.map((agent) => ({
        slug: agent.slug,
        name: agent.name,
        role: agent.role,
        skills: agent.skills.map((skill) => skill.name),
        is_self: selfSlug !== undefined && agent.slug === selfSlug,
      }));
      const diagnostics = scan.diagnostics.map((item) => ({
        slug: item.slug,
        errors: [...item.errors],
      }));

      const lines =
        agents.length === 0
          ? ["No valid agents found in ./.agents/."]
          : agents.map(
              (agent) =>
                `@${agent.slug} (${agent.name})${agent.is_self ? " [you]" : ""}: ${agent.role} | skills: ${agent.skills.length > 0 ? agent.skills.join(", ") : "none"}`,
            );

      if (diagnostics.length > 0) {
        lines.push(
          "",
          "Warnings:",
          ...diagnostics.map((item) => `- ${item.slug}: ${item.errors.join("; ")}`),
        );
      }

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: {
          agents,
          diagnostics,
        },
      };
    },
  );

  registerMcpTool(
    server,
    "get_agent_profile",
    {
      description:
        "Return one agent's header metadata and skill summaries ({ slug, name, role, is_self, skills }) without exposing its AGENTS.md prompt body.",
      inputSchema: z.object({
        slug: z.string().min(1).describe("Project agent slug under ./.agents/<slug>/"),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ slug }) => {
      const resolved = resolveAgentResult(projectDir, slug);
      if (!resolved.ok) {
        return formatErrorResult(resolved.errors.join("; "));
      }

      const { persona } = resolved;
      const skills = discoverAgentSkillSummaries(persona.skillsDir).map((skill) => ({
        name: skill.name,
        description: skill.description,
      }));
      const is_self = selfSlug !== undefined && persona.slug === selfSlug;
      const profile = {
        slug: persona.slug,
        name: persona.name,
        role: persona.role,
        is_self,
        skills,
      };

      const lines = [
        `@${profile.slug} (${profile.name})${profile.is_self ? " [you]" : ""}`,
        `Role: ${profile.role}`,
        profile.skills.length > 0 ? "Skills:" : "Skills: none",
        ...profile.skills.map((skill) => `- ${skill.name}: ${skill.description}`),
      ];

      return {
        content: [{ type: "text", text: lines.join("\n") }],
        structuredContent: profile,
      };
    },
  );

  return server;
}
