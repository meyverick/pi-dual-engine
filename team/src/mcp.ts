import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ActionLogStore } from "./action-log.ts";
import type { ConversationStore } from "./conversations.ts";
import type { AgentThinkingLevel } from "./frontmatter.ts";
import {
  type AgentPersona,
  type ForegroundIdentity,
  foregroundAliases,
  isCoordinatorAlias,
  anonymousForeground,
  discoverAgentSkillSummaries,
  isForegroundPersonaSlug,
  resolveAgentResult,
  resolveHandle,
  scanTeamRoster,
} from "./roster.ts";

export type AgentActivity = "idle" | "working";
export type TeamSessionRole = "main" | "worker";

export type LiveAgentSnapshot = {
  readonly handle: string;
  readonly role: TeamSessionRole;
  readonly activity: AgentActivity;
  readonly sessionFile?: string;
};

export type SpawnAgentOutcome = {
  readonly handle: string;
  readonly status: "online";
  readonly sessionFile?: string;
  readonly model?: string;
  readonly thinking?: AgentThinkingLevel;
};

export type TeamMcpCaller = {
  readonly handle: string;
  readonly role: TeamSessionRole;
};

export type MessageCreatedEvent = {
  readonly conversation: string;
  readonly sender: string;
  readonly messageId: number;
  readonly participants: readonly string[];
};

export type TeamMcpDeps = {
  readonly projectDir: string;
  readonly foreground?: ForegroundIdentity;
  readonly conversations: ConversationStore;
  readonly actionLog?: ActionLogStore;
  readonly resolveCaller: () => TeamMcpCaller | undefined;
  readonly listLiveAgents: () => ReadonlyMap<string, LiveAgentSnapshot>;
  readonly spawnWorker: (persona: AgentPersona) => Promise<SpawnAgentOutcome>;
  readonly despawnWorker: (handle: string) => Promise<void>;
  readonly onMessageCreated: (event: MessageCreatedEvent) => void;
};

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

export function createTeamMcpServer(serverRole: TeamSessionRole, deps: TeamMcpDeps): McpServer {
  const foreground = deps.foreground ?? anonymousForeground();
  const foregroundHandle = foreground.handle;
  const actionLog = deps.actionLog ?? new ActionLogStore();
  const aliasList = foregroundAliases(foregroundHandle)
    .map((handle) => `@${handle}`)
    .join(", ");
  const server = new McpServer(
    { name: "pi-team", version: "0.4.0" },
    {
      instructions:
        "Unified team catalog, specialist worker spawning, and lean async messaging for Pi. " +
        "Use list_agents and get_agent_profile to inspect ./.agents/ specialists. " +
        (serverRole === "main"
          ? "Use spawn_agent(slug) before messaging an unspawned specialist, and despawn_agent(handle) when finished. "
          : "") +
        "Use get_action_log to inspect recent timestamped tool executions, lifecycle events, and messages across the team. " +
        "Avoid sending empty acknowledgment replies ('thanks', 'got it') when no action or answer is needed.",
    },
  );

  const requireCaller = (): TeamMcpCaller => {
    const caller = deps.resolveCaller();
    if (!caller) {
      throw new Error("Team session is not registered or has closed.");
    }
    return caller;
  };

  registerMcpTool(
    server,
    "list_agents",
    {
      description:
        "List foreground session and every valid specialist in ./.agents/ with { slug, name, role, skills, metadata, status, activity?, is_self, launch? } and frontmatter diagnostics.",
      inputSchema: z.object({}).strict(),
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const caller = requireCaller();
        const live = deps.listLiveAgents();
        const scan = scanTeamRoster(deps.projectDir);
        const foregroundLive = live.get(foregroundHandle);
        const foregroundSkills = foreground.persona?.skillsDir
          ? discoverAgentSkillSummaries(foreground.persona.skillsDir).map((s) => s.name)
          : ([] as string[]);

        const foregroundEntry = {
          slug: foregroundHandle,
          name: foreground.persona?.name ?? foregroundHandle,
          role: foreground.role,
          skills: foregroundSkills,
          metadata: foreground.persona?.metadata ?? {},
          status: "online" as const,
          activity: foregroundLive?.activity ?? ("idle" as const),
          is_self: caller.handle === foregroundHandle,
          ...(isForegroundPersonaSlug(foregroundHandle) ? { launch: "foreground" as const } : {}),
        };

        const agents = [
          foregroundEntry,
          ...scan.agents
            .filter((agent) => agent.slug !== foregroundHandle && !isCoordinatorAlias(agent.slug))
            .map((agent) => {
              const workerLive = live.get(agent.slug);
              return {
                slug: agent.slug,
                name: agent.name,
                role: agent.role,
                skills: agent.skills.map((skill) => skill.name),
                metadata: agent.metadata,
                status: workerLive ? ("online" as const) : ("not_spawned" as const),
                ...(workerLive ? { activity: workerLive.activity } : {}),
                is_self: caller.handle === agent.slug,
              };
            }),
        ];

        const diagnostics = scan.diagnostics.map((item) => ({
          slug: item.slug,
          errors: [...item.errors],
        }));

        const lines = agents.map((agent) => {
          const stateText = agent.status === "online" ? `online/${agent.activity ?? "idle"}` : "not_spawned";
          const metaParts: string[] = [];
          const meta = agent.metadata as { model?: string; thinking?: string };
          if (meta.model) metaParts.push(`model=${meta.model}`);
          if (meta.thinking) metaParts.push(`thinking=${meta.thinking}`);
          const metaSuffix = metaParts.length > 0 ? ` [${metaParts.join(", ")}]` : "";
          const isForegroundRow = agent.slug === foregroundHandle;
          const launchSuffix =
            (agent as { launch?: string }).launch === "foreground" ? " [launch: foreground]" : "";
          const aliasSuffix = isForegroundRow ? ` (also reachable as ${aliasList})` : "";
          const skillsSuffix =
            isForegroundRow && agent.skills.length === 0
              ? ""
              : ` | skills: ${agent.skills.length > 0 ? agent.skills.join(", ") : "none"}`;
          return `@${agent.slug} (${stateText})${agent.is_self ? " [you]" : ""}${launchSuffix}${metaSuffix}: ${agent.role}${aliasSuffix}${skillsSuffix}`;
        });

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
            self: caller.handle,
            agents,
            diagnostics,
          },
        };
      } catch (error) {
        return formatErrorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  registerMcpTool(
    server,
    "get_agent_profile",
    {
      description:
        "Return one agent's header metadata, live status, and skill summaries ({ slug, name, role, metadata, status, activity?, is_self, skills }) without exposing its AGENTS.md prompt body.",
      inputSchema: z.object({
        slug: z
          .string()
          .min(1)
          .describe("Agent slug under ./.agents/<slug>/ (or 'main' / 'lead' for the foreground session)."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ slug }) => {
      try {
        const caller = requireCaller();
        const target = resolveHandle(foregroundHandle, slug);
        const live = deps.listLiveAgents();

        if (target === foregroundHandle) {
          const foregroundLive = live.get(foregroundHandle);
          const skills = foreground.persona?.skillsDir
            ? discoverAgentSkillSummaries(foreground.persona.skillsDir).map((skill) => ({
                name: skill.name,
                description: skill.description,
              }))
            : ([] as { name: string; description: string }[]);
          const profile = {
            slug: foregroundHandle,
            name: foreground.persona?.name ?? foregroundHandle,
            role: foreground.role,
            metadata: foreground.persona?.metadata ?? {},
            status: "online" as const,
            activity: foregroundLive?.activity ?? ("idle" as const),
            is_self: caller.handle === foregroundHandle,
            skills,
            ...(isForegroundPersonaSlug(foregroundHandle) ? { launch: "foreground" as const } : {}),
          };
          const aliasNote = `\nAlso reachable as ${aliasList}`;
          return {
            content: [
              {
                type: "text",
                text: `@${foregroundHandle} (online/${profile.activity})${profile.is_self ? " [you]" : ""}\nRole: ${profile.role}${aliasNote}`,
              },
            ],
            structuredContent: profile,
          };
        }

        const resolved = resolveAgentResult(deps.projectDir, target);
        if (!resolved.ok) {
          return formatErrorResult(resolved.errors.join("; "));
        }

        const { persona } = resolved;
        const workerLive = live.get(persona.slug);
        const skills = discoverAgentSkillSummaries(persona.skillsDir).map((skill) => ({
          name: skill.name,
          description: skill.description,
        }));
        const profile = {
          slug: persona.slug,
          name: persona.name,
          role: persona.role,
          metadata: persona.metadata,
          status: workerLive ? ("online" as const) : ("not_spawned" as const),
          ...(workerLive ? { activity: workerLive.activity } : {}),
          is_self: caller.handle === persona.slug,
          skills,
        };

        const stateText =
          profile.status === "online" ? `online/${workerLive?.activity ?? "idle"}` : "not_spawned";
        const lines = [
          `@${profile.slug} (${profile.name}, ${stateText})${profile.is_self ? " [you]" : ""}`,
          `Role: ${profile.role}`,
          ...(persona.metadata.model ? [`Model: ${persona.metadata.model}`] : []),
          ...(persona.metadata.thinking ? [`Thinking: ${persona.metadata.thinking}`] : []),
          profile.skills.length > 0 ? "Skills:" : "Skills: none",
          ...profile.skills.map((skill) => `- ${skill.name}: ${skill.description}`),
        ];

        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: profile,
        };
      } catch (error) {
        return formatErrorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  if (serverRole === "main") {
    registerMcpTool(
      server,
      "spawn_agent",
      {
        description:
          "Spawn a specialist agent from ./.agents/<slug>/ as a managed headless Pi worker using its AGENTS.md metadata (model & thinking). At most one live instance per slug.",
        inputSchema: z
          .object({
            slug: z.string().min(1).describe("Project specialist slug under ./.agents/<slug>/."),
          })
          .strict(),
      },
      async ({ slug }) => {
        try {
          const caller = requireCaller();
          if (caller.role !== "main") {
            return formatErrorResult(`Only @${foregroundHandle} may spawn agents.`);
          }

          const target = slug.trim().replace(/^@/, "");
          if (isForegroundPersonaSlug(target)) {
            return formatErrorResult(
              `Agent "@${target}" is a foreground persona. Start it with pi --lead instead of spawn_agent.`,
            );
          }
          const resolved = resolveAgentResult(deps.projectDir, target);
          if (!resolved.ok) {
            return formatErrorResult(resolved.errors.join("; "));
          }

          if (deps.listLiveAgents().has(resolved.persona.slug)) {
            return formatErrorResult(`Agent "@${resolved.persona.slug}" is already running.`);
          }

          const outcome = await deps.spawnWorker(resolved.persona);
          const metaParts: string[] = [];
          if (outcome.model) metaParts.push(`model=${outcome.model}`);
          if (outcome.thinking) metaParts.push(`thinking=${outcome.thinking}`);
          const metaSuffix = metaParts.length > 0 ? ` (${metaParts.join(", ")})` : "";

          return {
            content: [
              {
                type: "text",
                text: `Spawned @${outcome.handle}${metaSuffix}. Ready to receive messages via send_message.`,
              },
            ],
            structuredContent: {
              handle: outcome.handle,
              status: outcome.status,
              session_file: outcome.sessionFile ?? null,
              ...(outcome.model ? { model: outcome.model } : {}),
              ...(outcome.thinking ? { thinking: outcome.thinking } : {}),
            },
          };
        } catch (error) {
          return formatErrorResult(error instanceof Error ? error.message : String(error));
        }
      },
    );

    registerMcpTool(
      server,
      "despawn_agent",
      {
        description: "Cleanly stop and remove a spawned specialist worker by handle.",
        inputSchema: z
          .object({
            handle: z.string().min(1).describe("Handle of the running specialist to despawn."),
          })
          .strict(),
      },
      async ({ handle }) => {
        try {
          const caller = requireCaller();
          if (caller.role !== "main") {
            return formatErrorResult(`Only @${foregroundHandle} may despawn agents.`);
          }

          const target = resolveHandle(foregroundHandle, handle);
          if (target === foregroundHandle) {
            return formatErrorResult(`Cannot despawn @${target} (the foreground Pi session).`);
          }
          if (!deps.listLiveAgents().has(target)) {
            return formatErrorResult(`Agent "@${target}" is not currently spawned.`);
          }

          await deps.despawnWorker(target);
          return {
            content: [{ type: "text", text: `Despawned @${target}.` }],
            structuredContent: {
              handle: target,
              status: "not_spawned",
            },
          };
        } catch (error) {
          return formatErrorResult(error instanceof Error ? error.message : String(error));
        }
      },
    );
  }

  registerMcpTool(
    server,
    "send_message",
    {
      description:
        "Asynchronously send a message to one or more live agents (@lead or spawned specialists), auto-creating or continuing a conversation. Do not send empty acknowledgment replies.",
      inputSchema: z.object({
        to: z
          .array(z.string().min(1))
          .min(1)
          .describe("Recipient handle(s) currently online (e.g. ['backend'] or ['lead'])."),
        body: z.string().min(1).describe("Message content."),
        topic: z
          .string()
          .min(1)
          .optional()
          .describe("Optional conversation topic/slug (auto-derived from participants if omitted)."),
      }),
    },
    async ({ to, body, topic }) => {
      try {
        const caller = requireCaller();
        const live = deps.listLiveAgents();
        const normalizedTargets = [
          ...new Set(to.map((h) => resolveHandle(foregroundHandle, h)).filter(Boolean)),
        ];
        if (normalizedTargets.length === 0) {
          return formatErrorResult("At least one recipient handle is required.");
        }

        for (const target of normalizedTargets) {
          if (live.has(target)) continue;
          const catalogCheck = resolveAgentResult(deps.projectDir, target);
          if (catalogCheck.ok) {
            return formatErrorResult(
              `Agent "@${target}" is not spawned. Call spawn_agent("${target}") first.`,
            );
          }
          if (catalogCheck.reason === "invalid_frontmatter") {
            return formatErrorResult(
              `Agent "@${target}" is not spawned and has invalid AGENTS.md frontmatter: ${catalogCheck.errors.join("; ")}`,
            );
          }
          return formatErrorResult(
            `Unknown recipient "@${target}". Call list_agents() to inspect available agents.`,
          );
        }

        const sent = deps.conversations.sendMessage({
          sender: caller.handle,
          to: normalizedTargets,
          body,
          topic,
        });

        deps.onMessageCreated({
          conversation: sent.conversation,
          sender: caller.handle,
          messageId: sent.message.id,
          participants: sent.participants,
        });

        return {
          content: [
            {
              type: "text",
              text: `Sent #${sent.message.id} to #${sent.conversation} (${sent.participants.map((p) => `@${p}`).join(", ")}).`,
            },
          ],
          structuredContent: {
            conversation: sent.conversation,
            participants: sent.participants,
            message_id: sent.message.id,
            message: sent.message,
          },
        };
      } catch (error) {
        return formatErrorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  registerMcpTool(
    server,
    "read_messages",
    {
      description:
        "List active conversations and unread counts (when conversation is omitted), or read paginated messages in one conversation and advance your read cursor.",
      inputSchema: z.object({
        conversation: z
          .string()
          .min(1)
          .optional()
          .describe("Conversation slug to read (omit to list your conversations and unread counts)."),
        after_id: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe("Return messages with id > after_id (default 0)."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum messages to return (default 50, max 100)."),
      }),
    },
    async ({ conversation, after_id, limit }) => {
      try {
        const caller = requireCaller();
        if (!conversation || conversation.trim().length === 0) {
          const items = deps.conversations.listConversations(caller.handle);
          const lines = items.map(
            (c) =>
              `#${c.conversation} (${c.unreadCount} unread, ${c.messageCount} total) participants: ${c.participants.map((p) => `@${p}`).join(", ")}`,
          );
          return {
            content: [
              {
                type: "text",
                text: lines.length > 0 ? lines.join("\n") : "No active conversations.",
              },
            ],
            structuredContent: {
              conversations: items.map((c) => ({
                conversation: c.conversation,
                participants: c.participants,
                message_count: c.messageCount,
                unread_count: c.unreadCount,
                last_message_at: c.lastMessageAt,
              })),
            },
          };
        }

        const res = deps.conversations.readConversation(caller.handle, conversation, {
          afterId: after_id,
          limit,
        });
        const formatted = res.messages.map((m) => `[#${m.id}] @${m.sender} (${m.timestamp}): ${m.body}`);
        const footer = res.hasMore ? `\n... more messages available (next after_id=${res.nextAfterId})` : "";
        return {
          content: [
            {
              type: "text",
              text:
                formatted.length > 0
                  ? `${formatted.join("\n")}${footer}`
                  : `No new messages in #${res.conversation}.`,
            },
          ],
          structuredContent: {
            conversation: res.conversation,
            participants: res.participants,
            messages: res.messages,
            has_more: res.hasMore,
            next_after_id: res.nextAfterId,
          },
        };
      } catch (error) {
        return formatErrorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  registerMcpTool(
    server,
    "get_action_log",
    {
      description:
        "Read-only chronological action log of tool executions, worker lifecycle transitions, and team messages for the current session.",
      inputSchema: z
        .object({
          agent: z
            .string()
            .optional()
            .describe(
              "Optional agent handle to filter by (accepts @handle and main/lead aliases; omit for all).",
            ),
          limit: z
            .number()
            .int()
            .min(1)
            .optional()
            .describe(
              "Maximum number of most recent matching actions to return (omit for all retained actions).",
            ),
        })
        .strict(),
      annotations: { readOnlyHint: true },
    },
    async ({ agent, limit }) => {
      try {
        requireCaller();
        let resolvedAgent: string | undefined;
        if (agent !== undefined) {
          const trimmed = agent.trim().replace(/^@+/, "").trim();
          if (!trimmed) {
            return formatErrorResult("Agent filter must not be empty.");
          }
          resolvedAgent = resolveHandle(foregroundHandle, trimmed);
        }

        const result = actionLog.query({ agent: resolvedAgent, limit });
        const lines = result.entries.map((entry) => {
          const meta: string[] = [];
          if (entry.status !== undefined) meta.push(entry.status);
          if (entry.duration_ms !== undefined) meta.push(`${entry.duration_ms}ms`);
          const suffix = meta.length > 0 ? ` (${meta.join(", ")})` : "";
          return `[#${entry.id}] ${entry.timestamp} @${entry.agent} [${entry.kind}] ${entry.summary}${suffix}`;
        });

        let text: string;
        if (lines.length === 0) {
          text = resolvedAgent
            ? `No recorded actions for @${resolvedAgent}.`
            : "No recorded team actions yet.";
        } else {
          const footer = result.truncated
            ? `\n... showing ${result.returnedCount} of ${result.totalCount} retained actions (buffer capacity ${result.bufferCapacity}).`
            : "";
          text = `${lines.join("\n")}${footer}`;
        }

        return {
          content: [{ type: "text", text }],
          structuredContent: {
            agent: resolvedAgent ?? null,
            entries: result.entries,
            total_count: result.totalCount,
            returned_count: result.returnedCount,
            truncated: result.truncated,
            buffer_capacity: result.bufferCapacity,
          },
        };
      } catch (error) {
        return formatErrorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  return server;
}

export async function handleTeamMcpHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  serverRole: TeamSessionRole,
  deps: TeamMcpDeps,
  parsedBody?: unknown,
): Promise<void> {
  const server = createTeamMcpServer(serverRole, deps);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
  });

  res.on("close", () => {
    void transport.close().catch(() => undefined);
    void server.close().catch(() => undefined);
  });

  await server.connect(transport);
  await transport.handleRequest(req, res, parsedBody);
}
