import type { IncomingMessage, ServerResponse } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { type MessengerStore, MessengerStoreError } from "../store.ts";
import type { LiveSession, SessionRegistry } from "./registry.ts";

function formatErrorResult(message: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: "text", text: message }],
  };
}

function unknownRecipients(
  requested: readonly string[],
  registry: SessionRegistry,
  session: LiveSession,
): string[] {
  const known = new Set(
    registry.listProjectAgents(session.projectKey, session.canonicalCwd, session.teamId).map((a) => a.handle),
  );
  return requested.filter((handle) => !known.has(handle));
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

export function createMessengerMcpServer(
  sessionId: string,
  registry: SessionRegistry,
  store: MessengerStore,
): McpServer {
  const server = new McpServer(
    { name: "pi-messenger", version: "0.1.0" },
    {
      instructions:
        "Project-scoped messenger for discussing tasks with peer AI agents in the same directory. " +
        "Avoid sending empty acknowledgment replies ('thanks', 'got it') when no action or answer is needed.",
    },
  );

  const requireSession = (): LiveSession => {
    const session = registry.getSession(sessionId);
    if (!session) {
      throw new MessengerStoreError("FORBIDDEN", "Messenger session is not registered or has closed.");
    }
    return session;
  };

  registerMcpTool(
    server,
    "list_agents",
    {
      description:
        "List online Pi sessions and offline ./.agents/<slug>/AGENTS.md roster agents in the current project.",
      annotations: { readOnlyHint: true },
    },
    async () => {
      try {
        const session = requireSession();
        const agents = registry.listProjectAgents(session.projectKey, session.canonicalCwd, session.teamId);
        const lines = agents.map(
          (a) => `@${a.handle} (${a.status}, ${a.source})${a.handle === session.handle ? " [you]" : ""}`,
        );
        return {
          content: [
            {
              type: "text",
              text: lines.length > 0 ? lines.join("\n") : "No agents discovered in this project.",
            },
          ],
          structuredContent: { self: session.handle, agents },
        };
      } catch (error) {
        return formatErrorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  registerMcpTool(
    server,
    "list_threads",
    {
      description: "List discussion threads you participate in for the current project, with unread counts.",
      inputSchema: z.object({
        unread_only: z.boolean().optional().describe("Only return threads with unread messages."),
        include_resolved: z.boolean().optional().describe("Include resolved threads (default false)."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ unread_only, include_resolved }) => {
      try {
        const session = requireSession();
        const threads = await store.listThreads(session.teamId, session.canonicalCwd, session.handle, {
          unreadOnly: unread_only,
          includeResolved: include_resolved,
        });
        const lines = threads.map((t) => {
          const ref = t.home === session.teamId ? t.slug : `${t.slug}@${t.home.slice(0, 8)}`;
          return `#${ref} [${t.status}] (${t.unreadCount} unread) participants: ${t.participants.map((p) => `@${p}`).join(", ")}`;
        });
        return {
          content: [{ type: "text", text: lines.length > 0 ? lines.join("\n") : "No matching threads." }],
          structuredContent: { threads },
        };
      } catch (error) {
        return formatErrorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  registerMcpTool(
    server,
    "create_thread",
    {
      description:
        "Start a new targeted discussion thread with one or more project agents and post the opening message. Do not send empty acknowledgment replies.",
      inputSchema: z.object({
        topic: z.string().min(1).describe("Short topic name (normalized to a readable #slug)."),
        participants: z
          .array(z.string().min(1))
          .min(1)
          .describe("Target agent handles from list_agents in the same project."),
        body: z.string().min(1).describe("Initial message body."),
      }),
    },
    async ({ topic, participants, body }) => {
      try {
        const session = requireSession();
        const missing = unknownRecipients(participants, registry, session);
        if (missing.length > 0) {
          return formatErrorResult(
            `Unknown recipient(s) in this project: ${missing.join(", ")}. Call list_agents to inspect available handles.`,
          );
        }
        const { thread, message } = await store.createThread(
          session.teamId,
          session.canonicalCwd,
          session.handle,
          { topic, participants, body },
        );
        registry.notifyMessageCreated(
          session.projectKey,
          thread.slug,
          session.handle,
          message.id,
          thread.participants,
          thread.home,
        );
        return {
          content: [
            {
              type: "text",
              text: `Created #${thread.slug} with ${thread.participants.map((p) => `@${p}`).join(", ")} (message #${message.id}).`,
            },
          ],
          structuredContent: { thread: thread.slug, participants: thread.participants, message },
        };
      } catch (error) {
        return formatErrorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  registerMcpTool(
    server,
    "send_message",
    {
      description:
        "Post a message to an existing thread you participate in. Only reply when you have substantive information, a question, or an action.",
      inputSchema: z.object({
        thread: z.string().min(1).describe("Thread slug (without leading #)."),
        body: z.string().min(1).describe("Message content."),
      }),
    },
    async ({ thread, body }) => {
      try {
        const session = requireSession();
        const slug = thread.replace(/^#/, "");
        const result = await store.sendMessage(
          session.teamId,
          session.canonicalCwd,
          session.handle,
          slug,
          body,
        );
        registry.notifyMessageCreated(
          session.projectKey,
          result.thread.slug,
          session.handle,
          result.message.id,
          result.thread.participants,
          result.thread.home,
        );
        return {
          content: [{ type: "text", text: `Sent #${result.message.id} to #${result.thread.slug}.` }],
          structuredContent: { thread: result.thread.slug, message: result.message },
        };
      } catch (error) {
        return formatErrorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  registerMcpTool(
    server,
    "read_thread",
    {
      description: "Read messages in a thread you participate in and advance your read cursor.",
      inputSchema: z.object({
        thread: z.string().min(1).describe("Thread slug (without leading #)."),
        after_id: z.number().int().min(0).optional().describe("Return messages with id > after_id."),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe("Maximum messages to return (default 50)."),
      }),
    },
    async ({ thread, after_id, limit }) => {
      try {
        const session = requireSession();
        const slug = thread.replace(/^#/, "");
        const res = await store.readThread(session.teamId, session.canonicalCwd, session.handle, slug, {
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
                formatted.length > 0 ? `${formatted.join("\n")}${footer}` : `No new messages in #${slug}.`,
            },
          ],
          structuredContent: {
            thread: res.thread.slug,
            status: res.thread.status,
            participants: res.thread.participants,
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
    "add_participants",
    {
      description: "Invite additional project agents into an existing thread you participate in.",
      inputSchema: z.object({
        thread: z.string().min(1).describe("Thread slug (without leading #)."),
        participants: z.array(z.string().min(1)).min(1).describe("Agent handles to add."),
      }),
    },
    async ({ thread, participants }) => {
      try {
        const session = requireSession();
        const slug = thread.replace(/^#/, "");
        const missing = unknownRecipients(participants, registry, session);
        if (missing.length > 0) {
          return formatErrorResult(
            `Unknown recipient(s) in this project: ${missing.join(", ")}. Call list_agents to inspect available handles.`,
          );
        }
        const res = await store.addParticipants(
          session.teamId,
          session.canonicalCwd,
          session.handle,
          slug,
          participants,
        );
        return {
          content: [
            {
              type: "text",
              text:
                res.added.length > 0
                  ? `Added ${res.added.map((a) => `@${a}`).join(", ")} to #${res.thread.slug}.`
                  : `All specified agents are already in #${res.thread.slug}.`,
            },
          ],
          structuredContent: {
            thread: res.thread.slug,
            added: res.added,
            participants: res.thread.participants,
          },
        };
      } catch (error) {
        return formatErrorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  registerMcpTool(
    server,
    "resolve_thread",
    {
      description: "Mark a thread you participate in as resolved once its discussion is complete.",
      inputSchema: z.object({
        thread: z.string().min(1).describe("Thread slug (without leading #)."),
      }),
    },
    async ({ thread }) => {
      try {
        const session = requireSession();
        const slug = thread.replace(/^#/, "");
        const updated = await store.resolveThread(session.teamId, session.canonicalCwd, session.handle, slug);
        return {
          content: [{ type: "text", text: `Marked #${updated.slug} as resolved.` }],
          structuredContent: { thread: updated.slug, status: updated.status },
        };
      } catch (error) {
        return formatErrorResult(error instanceof Error ? error.message : String(error));
      }
    },
  );

  return server;
}

export async function handleMcpHttpRequest(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string,
  registry: SessionRegistry,
  store: MessengerStore,
  parsedBody?: unknown,
): Promise<void> {
  const server = createMessengerMcpServer(sessionId, registry, store);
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
