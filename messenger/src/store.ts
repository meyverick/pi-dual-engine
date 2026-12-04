import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeSlug } from "./project.ts";
import type {
  PendingNudgeItem,
  ThreadCursor,
  ThreadMessage,
  ThreadMetadata,
  ThreadSummary,
} from "./types.ts";

type ThreadsFile = {
  readonly threads: Record<string, ThreadMetadata>;
};

export type ReadThreadResult = {
  readonly thread: ThreadMetadata;
  readonly messages: readonly ThreadMessage[];
  readonly hasMore: boolean;
  readonly nextAfterId: number | null;
};

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tempPath, JSON.stringify(data, null, 2), "utf8");
  renameSync(tempPath, filePath);
}

function readJsonSafe<T>(filePath: string): T | undefined {
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export class MessengerStoreError extends Error {
  readonly code: "NOT_FOUND" | "FORBIDDEN" | "INVALID_INPUT";
  constructor(code: "NOT_FOUND" | "FORBIDDEN" | "INVALID_INPUT", message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Durable per-project mailbox store backed by atomic `threads.json` and append-only `threads/<slug>.jsonl`.
 * All writes for a project serialize through an in-memory promise queue.
 */
export class MessengerStore {
  readonly homeDir: string;
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly cache = new Map<string, Record<string, ThreadMetadata>>();

  constructor(homeDir: string) {
    this.homeDir = homeDir;
    mkdirSync(join(this.homeDir, "projects"), { recursive: true });
  }

  private projectDir(projectKey: string): string {
    return join(this.homeDir, "projects", projectKey);
  }

  private threadsJsonPath(projectKey: string): string {
    return join(this.projectDir(projectKey), "threads.json");
  }

  private threadMessagesPath(projectKey: string, slug: string): string {
    return join(this.projectDir(projectKey), "threads", `${slug}.jsonl`);
  }

  private enqueue<T>(projectKey: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.queues.get(projectKey) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.queues.set(
      projectKey,
      next.catch(() => undefined),
    );
    return next;
  }

  private ensureProject(projectKey: string, canonicalCwd: string): Record<string, ThreadMetadata> {
    const existing = this.cache.get(projectKey);
    if (existing) return existing;

    const dir = this.projectDir(projectKey);
    mkdirSync(join(dir, "threads"), { recursive: true });
    const projectFile = join(dir, "project.json");
    if (!existsSync(projectFile)) {
      writeJsonAtomic(projectFile, { cwd: canonicalCwd, createdAt: new Date().toISOString() });
    }
    const loaded = readJsonSafe<ThreadsFile>(this.threadsJsonPath(projectKey));
    const map: Record<string, ThreadMetadata> = loaded?.threads ? { ...loaded.threads } : {};
    this.cache.set(projectKey, map);
    return map;
  }

  private saveThreads(projectKey: string, map: Record<string, ThreadMetadata>): void {
    writeJsonAtomic(this.threadsJsonPath(projectKey), { threads: map });
  }

  private cursorFor(thread: ThreadMetadata, handle: string): ThreadCursor {
    return thread.cursors[handle] ?? { read: 0, notified: 0 };
  }

  private deduplicateSlug(base: string, threads: Record<string, ThreadMetadata>): string {
    if (!threads[base]) return base;
    for (let n = 2; ; n++) {
      const candidate = `${base.slice(0, Math.max(1, 64 - String(n).length - 1))}-${n}`;
      if (!threads[candidate]) return candidate;
    }
  }

  private readMessagesFromDisk(projectKey: string, slug: string): ThreadMessage[] {
    const path = this.threadMessagesPath(projectKey, slug);
    if (!existsSync(path)) return [];
    const raw = readFileSync(path, "utf8");
    const messages: ThreadMessage[] = [];
    for (const line of raw.split("\n")) {
      if (!line.trim()) continue;
      try {
        messages.push(JSON.parse(line) as ThreadMessage);
      } catch {
        // Ignore malformed trailing line if any.
      }
    }
    return messages;
  }

  async listThreads(
    projectKey: string,
    canonicalCwd: string,
    handle: string,
    options: { readonly unreadOnly?: boolean; readonly includeResolved?: boolean } = {},
  ): Promise<ThreadSummary[]> {
    return this.enqueue(projectKey, () => {
      const threads = this.ensureProject(projectKey, canonicalCwd);
      const result: ThreadSummary[] = [];
      for (const thread of Object.values(threads)) {
        if (!thread.participants.includes(handle)) continue;
        if (!options.includeResolved && thread.status === "resolved") continue;
        const cursor = this.cursorFor(thread, handle);
        const unreadCount = Math.max(0, thread.latestMessageId - cursor.read);
        if (options.unreadOnly && unreadCount === 0) continue;
        result.push({
          slug: thread.slug,
          title: thread.title,
          participants: [...thread.participants],
          status: thread.status,
          updatedAt: thread.updatedAt,
          latestMessageId: thread.latestMessageId,
          unreadCount,
        });
      }
      return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    });
  }

  async createThread(
    projectKey: string,
    canonicalCwd: string,
    creator: string,
    input: {
      readonly topic: string;
      readonly participants: readonly string[];
      readonly body: string;
    },
  ): Promise<{ readonly thread: ThreadMetadata; readonly message: ThreadMessage }> {
    return this.enqueue(projectKey, () => {
      const baseSlug = normalizeSlug(input.topic);
      if (!baseSlug) {
        throw new MessengerStoreError("INVALID_INPUT", "Thread topic must contain alphanumeric characters.");
      }
      const body = input.body.trim();
      if (!body) {
        throw new MessengerStoreError("INVALID_INPUT", "Initial message body must not be empty.");
      }
      const participantSet = new Set<string>([creator, ...input.participants]);
      if (participantSet.size < 1) {
        throw new MessengerStoreError("INVALID_INPUT", "Thread must have at least one participant.");
      }

      const threads = this.ensureProject(projectKey, canonicalCwd);
      const slug = this.deduplicateSlug(baseSlug, threads);
      const now = new Date().toISOString();
      const message: ThreadMessage = { id: 1, sender: creator, body, timestamp: now };

      const cursors: Record<string, ThreadCursor> = {};
      for (const participant of participantSet) {
        cursors[participant] = participant === creator ? { read: 1, notified: 1 } : { read: 0, notified: 0 };
      }

      const thread: ThreadMetadata = {
        slug,
        title: input.topic.trim(),
        participants: [...participantSet],
        status: "open",
        createdAt: now,
        updatedAt: now,
        latestMessageId: 1,
        cursors,
      };

      appendFileSync(this.threadMessagesPath(projectKey, slug), `${JSON.stringify(message)}\n`, "utf8");
      threads[slug] = thread;
      this.saveThreads(projectKey, threads);
      return { thread, message };
    });
  }

  async sendMessage(
    projectKey: string,
    canonicalCwd: string,
    sender: string,
    threadSlug: string,
    bodyText: string,
  ): Promise<{ readonly thread: ThreadMetadata; readonly message: ThreadMessage }> {
    return this.enqueue(projectKey, () => {
      const body = bodyText.trim();
      if (!body) {
        throw new MessengerStoreError("INVALID_INPUT", "Message body must not be empty.");
      }
      const threads = this.ensureProject(projectKey, canonicalCwd);
      const existing = threads[threadSlug];
      if (!existing) {
        throw new MessengerStoreError("NOT_FOUND", `Thread "${threadSlug}" does not exist in this project.`);
      }
      if (!existing.participants.includes(sender)) {
        throw new MessengerStoreError(
          "FORBIDDEN",
          `Agent "${sender}" is not a participant of thread "${threadSlug}".`,
        );
      }

      const nextId = existing.latestMessageId + 1;
      const now = new Date().toISOString();
      const message: ThreadMessage = { id: nextId, sender, body, timestamp: now };
      const prevCursor = this.cursorFor(existing, sender);
      const updatedCursors: Record<string, ThreadCursor> = {
        ...existing.cursors,
        [sender]: {
          read: Math.max(prevCursor.read, nextId),
          notified: Math.max(prevCursor.notified, nextId),
        },
      };
      const updatedThread: ThreadMetadata = {
        ...existing,
        updatedAt: now,
        latestMessageId: nextId,
        cursors: updatedCursors,
      };

      appendFileSync(this.threadMessagesPath(projectKey, threadSlug), `${JSON.stringify(message)}\n`, "utf8");
      threads[threadSlug] = updatedThread;
      this.saveThreads(projectKey, threads);
      return { thread: updatedThread, message };
    });
  }

  async readThread(
    projectKey: string,
    canonicalCwd: string,
    reader: string,
    threadSlug: string,
    options: { readonly afterId?: number; readonly limit?: number; readonly advanceCursor?: boolean } = {},
  ): Promise<ReadThreadResult> {
    return this.enqueue(projectKey, () => {
      const threads = this.ensureProject(projectKey, canonicalCwd);
      const existing = threads[threadSlug];
      if (!existing) {
        throw new MessengerStoreError("NOT_FOUND", `Thread "${threadSlug}" does not exist in this project.`);
      }
      if (!existing.participants.includes(reader)) {
        throw new MessengerStoreError(
          "FORBIDDEN",
          `Agent "${reader}" is not a participant of thread "${threadSlug}".`,
        );
      }

      const afterId = options.afterId ?? 0;
      const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
      const all = this.readMessagesFromDisk(projectKey, threadSlug).filter((m) => m.id > afterId);
      const page = all.slice(0, limit);
      const hasMore = all.length > page.length;
      const lastReturnedId = page.length > 0 ? (page[page.length - 1]?.id ?? afterId) : afterId;
      const nextAfterId = hasMore ? lastReturnedId : null;

      let updatedThread = existing;
      if (options.advanceCursor !== false && page.length > 0) {
        const prev = this.cursorFor(existing, reader);
        const nextRead = Math.max(prev.read, lastReturnedId);
        const nextNotified = Math.max(prev.notified, nextRead);
        if (nextRead !== prev.read || nextNotified !== prev.notified) {
          updatedThread = {
            ...existing,
            cursors: {
              ...existing.cursors,
              [reader]: { read: nextRead, notified: nextNotified },
            },
          };
          threads[threadSlug] = updatedThread;
          this.saveThreads(projectKey, threads);
        }
      }

      return { thread: updatedThread, messages: page, hasMore, nextAfterId };
    });
  }

  /** Read-only inspection for human `/messenger thread <slug>` — never checks participation or mutates cursors. */
  async inspectThread(
    projectKey: string,
    canonicalCwd: string,
    threadSlug: string,
    limit = 50,
  ): Promise<{ readonly thread: ThreadMetadata; readonly messages: readonly ThreadMessage[] }> {
    return this.enqueue(projectKey, () => {
      const threads = this.ensureProject(projectKey, canonicalCwd);
      const existing = threads[threadSlug];
      if (!existing) {
        throw new MessengerStoreError("NOT_FOUND", `Thread "${threadSlug}" does not exist in this project.`);
      }
      const all = this.readMessagesFromDisk(projectKey, threadSlug);
      const clamped = Math.min(Math.max(limit, 1), 200);
      return { thread: existing, messages: all.slice(-clamped) };
    });
  }

  async addParticipants(
    projectKey: string,
    canonicalCwd: string,
    actor: string,
    threadSlug: string,
    newParticipants: readonly string[],
  ): Promise<{ readonly thread: ThreadMetadata; readonly added: readonly string[] }> {
    return this.enqueue(projectKey, () => {
      const threads = this.ensureProject(projectKey, canonicalCwd);
      const existing = threads[threadSlug];
      if (!existing) {
        throw new MessengerStoreError("NOT_FOUND", `Thread "${threadSlug}" does not exist in this project.`);
      }
      if (!existing.participants.includes(actor)) {
        throw new MessengerStoreError(
          "FORBIDDEN",
          `Agent "${actor}" is not a participant of thread "${threadSlug}".`,
        );
      }

      const added: string[] = [];
      const participants = [...existing.participants];
      const cursors: Record<string, ThreadCursor> = { ...existing.cursors };
      for (const candidate of newParticipants) {
        if (!participants.includes(candidate)) {
          participants.push(candidate);
          cursors[candidate] = { read: 0, notified: 0 };
          added.push(candidate);
        }
      }

      if (added.length === 0) return { thread: existing, added };
      const updated: ThreadMetadata = {
        ...existing,
        participants,
        cursors,
        updatedAt: new Date().toISOString(),
      };
      threads[threadSlug] = updated;
      this.saveThreads(projectKey, threads);
      return { thread: updated, added };
    });
  }

  async resolveThread(
    projectKey: string,
    canonicalCwd: string,
    actor: string,
    threadSlug: string,
  ): Promise<ThreadMetadata> {
    return this.enqueue(projectKey, () => {
      const threads = this.ensureProject(projectKey, canonicalCwd);
      const existing = threads[threadSlug];
      if (!existing) {
        throw new MessengerStoreError("NOT_FOUND", `Thread "${threadSlug}" does not exist in this project.`);
      }
      if (!existing.participants.includes(actor)) {
        throw new MessengerStoreError(
          "FORBIDDEN",
          `Agent "${actor}" is not a participant of thread "${threadSlug}".`,
        );
      }
      if (existing.status === "resolved") return existing;
      const updated: ThreadMetadata = {
        ...existing,
        status: "resolved",
        updatedAt: new Date().toISOString(),
      };
      threads[threadSlug] = updated;
      this.saveThreads(projectKey, threads);
      return updated;
    });
  }

  async getPendingNudges(
    projectKey: string,
    canonicalCwd: string,
    handle: string,
    mode: "notified" | "offline" = "notified",
  ): Promise<PendingNudgeItem[]> {
    return this.enqueue(projectKey, () => {
      const threads = this.ensureProject(projectKey, canonicalCwd);
      const items: PendingNudgeItem[] = [];
      for (const thread of Object.values(threads)) {
        if (!thread.participants.includes(handle)) continue;
        const cursor = this.cursorFor(thread, handle);
        const watermark = mode === "offline" ? cursor.read : cursor.notified;
        if (thread.latestMessageId <= watermark) continue;

        const unseen = this.readMessagesFromDisk(projectKey, thread.slug).filter(
          (m) => m.id > watermark && m.sender !== handle,
        );
        if (unseen.length === 0) continue;
        const senders = [...new Set(unseen.map((m) => m.sender))];
        items.push({
          thread: thread.slug,
          unreadCount: Math.max(0, thread.latestMessageId - cursor.read),
          senders,
          latestMessageId: thread.latestMessageId,
        });
      }
      return items;
    });
  }

  async ackNotified(
    projectKey: string,
    canonicalCwd: string,
    handle: string,
    acks: readonly { readonly thread: string; readonly latestMessageId: number }[],
  ): Promise<void> {
    if (acks.length === 0) return;
    return this.enqueue(projectKey, () => {
      const threads = this.ensureProject(projectKey, canonicalCwd);
      let dirty = false;
      for (const ack of acks) {
        const existing = threads[ack.thread];
        if (!existing || !existing.participants.includes(handle)) continue;
        const prev = this.cursorFor(existing, handle);
        const nextNotified = Math.max(prev.notified, ack.latestMessageId);
        if (nextNotified !== prev.notified) {
          threads[ack.thread] = {
            ...existing,
            cursors: {
              ...existing.cursors,
              [handle]: { read: prev.read, notified: nextNotified },
            },
          };
          dirty = true;
        }
      }
      if (dirty) this.saveThreads(projectKey, threads);
    });
  }

  async getUnreadTotal(projectKey: string, canonicalCwd: string, handle: string): Promise<number> {
    return this.enqueue(projectKey, () => {
      const threads = this.ensureProject(projectKey, canonicalCwd);
      let total = 0;
      for (const thread of Object.values(threads)) {
        if (!thread.participants.includes(handle)) continue;
        const cursor = this.cursorFor(thread, handle);
        total += Math.max(0, thread.latestMessageId - cursor.read);
      }
      return total;
    });
  }
}
