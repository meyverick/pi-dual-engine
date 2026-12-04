export type ThreadStatus = "open" | "resolved";

export type AgentSource = "roster" | "session";

export type AgentStatus = "online" | "offline";

export type AgentInfo = {
  readonly handle: string;
  readonly status: AgentStatus;
  readonly source: AgentSource;
  readonly sessionId?: string;
};

export type ThreadCursor = {
  readonly read: number;
  readonly notified: number;
};

export type ThreadMetadata = {
  readonly slug: string;
  readonly title: string;
  readonly participants: string[];
  readonly status: ThreadStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly latestMessageId: number;
  readonly cursors: Record<string, ThreadCursor>;
};

export type ThreadMessage = {
  readonly id: number;
  readonly sender: string;
  readonly body: string;
  readonly timestamp: string;
};

export type ThreadSummary = {
  readonly slug: string;
  readonly title: string;
  readonly participants: readonly string[];
  readonly status: ThreadStatus;
  readonly updatedAt: string;
  readonly latestMessageId: number;
  readonly unreadCount: number;
};

export type PendingNudgeItem = {
  readonly thread: string;
  readonly unreadCount: number;
  readonly senders: readonly string[];
  readonly latestMessageId: number;
};

export type DaemonInfo = {
  readonly pid: number;
  readonly port: number;
  readonly token: string;
  readonly startedAt: number;
  readonly version: string;
};
