export const DEFAULT_ACTION_LOG_CAPACITY = 1000;
export const MAX_ACTION_SUMMARY_LENGTH = 160;

export type ActionLogKind = "tool" | "lifecycle" | "message";
export type ActionLogStatus = "ok" | "error";
export type WorkerLifecycleAction = "online" | "despawned" | "exited";

export type ActionLogEntry = {
  readonly id: number;
  readonly timestamp: string;
  readonly agent: string;
  readonly kind: ActionLogKind;
  readonly action: string;
  readonly summary: string;
  readonly status?: ActionLogStatus;
  readonly duration_ms?: number;
};

export type ActionLogQueryOptions = {
  readonly agent?: string;
  readonly limit?: number;
};

export type ActionLogQueryResult = {
  readonly entries: readonly ActionLogEntry[];
  readonly totalCount: number;
  readonly returnedCount: number;
  readonly truncated: boolean;
  readonly bufferCapacity: number;
};

function normalizeWhitespace(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function truncateSummary(value: string, maxLength = MAX_ACTION_SUMMARY_LENGTH): string {
  const normalized = normalizeWhitespace(value);
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, maxLength - 3)}...`;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

function firstString(obj: Record<string, unknown> | undefined, keys: readonly string[]): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string") {
      const trimmed = normalizeWhitespace(val);
      if (trimmed.length > 0) {
        return trimmed;
      }
    }
  }
  return undefined;
}

function formatHandle(raw: string): string {
  const stripped = raw.replace(/^@+/, "");
  return `@${stripped}`;
}

function stripTeamMcpPrefix(toolName: string): string {
  return toolName.startsWith("mcp__team__") ? toolName.slice("mcp__team__".length) : toolName;
}

export function isSelfExcludedActionLogTool(toolName: string): boolean {
  return stripTeamMcpPrefix(toolName) === "get_action_log";
}

export function isSendMessageTool(toolName: string): boolean {
  return stripTeamMcpPrefix(toolName) === "send_message";
}

/**
 * Produces a single-line, bounded (<= 160 char) summary of a tool call without
 * retaining raw file contents or large payloads.
 */
export function summarizeToolExecution(toolName: string, args: unknown): string {
  const obj = asRecord(args);
  const shortName = stripTeamMcpPrefix(toolName);

  if (shortName === "bash" || shortName === "shell") {
    const cmd = firstString(obj, ["command", "cmd"]);
    return truncateSummary(cmd ? `bash: ${cmd}` : "bash");
  }

  if (shortName === "read" || shortName === "write" || shortName === "edit") {
    const targetPath = firstString(obj, ["path", "file_path", "filePath"]);
    return truncateSummary(targetPath ? `${shortName} ${targetPath}` : shortName);
  }

  if (shortName === "grep" || shortName === "find" || shortName === "glob" || shortName === "ls") {
    const patternOrPath = firstString(obj, ["pattern", "query", "path", "file_path", "dir"]);
    return truncateSummary(patternOrPath ? `${shortName} ${patternOrPath}` : shortName);
  }

  if (shortName === "spawn_agent") {
    const slug = firstString(obj, ["slug"]);
    return truncateSummary(slug ? `spawn_agent ${formatHandle(slug)}` : "spawn_agent");
  }

  if (shortName === "despawn_agent") {
    const handle = firstString(obj, ["handle"]);
    return truncateSummary(handle ? `despawn_agent ${formatHandle(handle)}` : "despawn_agent");
  }

  if (shortName === "read_messages") {
    const conversation = firstString(obj, ["conversation", "topic"]);
    return truncateSummary(
      conversation ? `read_messages #${conversation.replace(/^#+/, "")}` : "read_messages (inbox)",
    );
  }

  if (shortName === "get_agent_profile") {
    const slug = firstString(obj, ["slug"]);
    return truncateSummary(slug ? `get_agent_profile ${formatHandle(slug)}` : "get_agent_profile");
  }

  if (shortName === "list_agents") {
    return "list_agents";
  }

  if (!obj) {
    return truncateSummary(toolName);
  }

  const pairs: string[] = [];
  for (const [key, val] of Object.entries(obj)) {
    if (pairs.length >= 3) break;
    if (typeof val === "string") {
      const normalized = normalizeWhitespace(val);
      if (normalized.length > 0 && normalized.length <= 48) {
        pairs.push(`${key}=${normalized}`);
      }
    } else if (typeof val === "number" || typeof val === "boolean") {
      pairs.push(`${key}=${String(val)}`);
    }
  }

  return truncateSummary(pairs.length > 0 ? `${toolName} ${pairs.join(" ")}` : toolName);
}

type PendingToolCall = {
  readonly agent: string;
  readonly toolName: string;
  readonly summary: string;
};

/**
 * Bounded, in-memory session action log owned by the pi-team hub.
 */
export class ActionLogStore {
  readonly capacity: number;
  private readonly entries: ActionLogEntry[] = [];
  private readonly pendingCalls = new Map<string, PendingToolCall>();
  private readonly evictedByAgent = new Map<string, number>();
  private totalEvicted = 0;
  private nextId = 1;

  constructor(capacity = DEFAULT_ACTION_LOG_CAPACITY) {
    if (!Number.isInteger(capacity) || capacity < 1) {
      throw new Error(`ActionLogStore capacity must be a positive integer (received ${String(capacity)}).`);
    }
    this.capacity = capacity;
  }

  recordToolStart(input: {
    readonly agent: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly args?: unknown;
  }): void {
    if (isSelfExcludedActionLogTool(input.toolName)) {
      return;
    }
    const key = `${input.agent}:${input.toolCallId}`;
    this.pendingCalls.set(key, {
      agent: input.agent,
      toolName: input.toolName,
      summary: summarizeToolExecution(input.toolName, input.args),
    });
  }

  recordToolEnd(input: {
    readonly agent: string;
    readonly toolCallId: string;
    readonly toolName: string;
    readonly isError: boolean;
    readonly durationMs?: number;
    readonly nowIso?: string;
  }): ActionLogEntry | undefined {
    const key = `${input.agent}:${input.toolCallId}`;
    const pending = this.pendingCalls.get(key);
    this.pendingCalls.delete(key);

    if (isSelfExcludedActionLogTool(input.toolName)) {
      return undefined;
    }

    if (isSendMessageTool(input.toolName) && !input.isError) {
      return undefined;
    }

    return this.append({
      agent: input.agent,
      kind: "tool",
      action: input.toolName,
      summary: pending?.summary ?? truncateSummary(input.toolName),
      status: input.isError ? "error" : "ok",
      ...(input.durationMs !== undefined && Number.isFinite(input.durationMs)
        ? { duration_ms: Math.max(0, Math.round(input.durationMs)) }
        : {}),
      nowIso: input.nowIso,
    });
  }

  clearPendingForAgent(agent: string): void {
    for (const [key, pending] of this.pendingCalls.entries()) {
      if (pending.agent === agent) {
        this.pendingCalls.delete(key);
      }
    }
  }

  recordLifecycle(input: {
    readonly agent: string;
    readonly action: WorkerLifecycleAction;
    readonly summary?: string;
    readonly nowIso?: string;
  }): ActionLogEntry {
    const defaultSummary =
      input.action === "online"
        ? `${formatHandle(input.agent)} online`
        : input.action === "despawned"
          ? `${formatHandle(input.agent)} despawned`
          : `${formatHandle(input.agent)} exited`;

    return this.append({
      agent: input.agent,
      kind: "lifecycle",
      action: input.action,
      summary: truncateSummary(input.summary ?? defaultSummary),
      nowIso: input.nowIso,
    });
  }

  recordMessage(input: {
    readonly sender: string;
    readonly recipients: readonly string[];
    readonly conversation: string;
    readonly messageId: number;
    readonly nowIso?: string;
  }): ActionLogEntry {
    const recipientText =
      input.recipients.length > 0
        ? input.recipients.map((recipient) => formatHandle(recipient)).join(", ")
        : "(none)";
    const summary = truncateSummary(
      `send_message -> ${recipientText} (#${input.conversation}, #${input.messageId})`,
    );

    return this.append({
      agent: input.sender,
      kind: "message",
      action: "send_message",
      summary,
      nowIso: input.nowIso,
    });
  }

  query(options?: ActionLogQueryOptions): ActionLogQueryResult {
    const agentFilter = options?.agent;
    const matched =
      agentFilter !== undefined ? this.entries.filter((entry) => entry.agent === agentFilter) : this.entries;

    const limit = options?.limit;
    const entries = limit !== undefined ? matched.slice(-limit) : [...matched];

    const evictedForScope =
      agentFilter !== undefined ? (this.evictedByAgent.get(agentFilter) ?? 0) : this.totalEvicted;
    const truncated = evictedForScope > 0 || entries.length < matched.length;

    return {
      entries,
      totalCount: matched.length,
      returnedCount: entries.length,
      truncated,
      bufferCapacity: this.capacity,
    };
  }

  private append(input: {
    readonly agent: string;
    readonly kind: ActionLogKind;
    readonly action: string;
    readonly summary: string;
    readonly status?: ActionLogStatus;
    readonly duration_ms?: number;
    readonly nowIso?: string;
  }): ActionLogEntry {
    const entry: ActionLogEntry = {
      id: this.nextId++,
      timestamp: input.nowIso ?? new Date().toISOString(),
      agent: input.agent,
      kind: input.kind,
      action: input.action,
      summary: input.summary,
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.duration_ms !== undefined ? { duration_ms: input.duration_ms } : {}),
    };

    this.entries.push(entry);
    while (this.entries.length > this.capacity) {
      const evicted = this.entries.shift();
      if (evicted) {
        this.totalEvicted += 1;
        this.evictedByAgent.set(evicted.agent, (this.evictedByAgent.get(evicted.agent) ?? 0) + 1);
      }
    }

    return entry;
  }
}
