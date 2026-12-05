import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ensureStateDir, normalizeSlug } from "./project.ts";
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

export function writeJsonAtomic(filePath: string, data: unknown): void {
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

function displayRef(slug: string, home: string, callerTeam: string): string {
  return home === callerTeam ? slug : `${slug}@${home.slice(0, 8)}`;
}

/**
 * Durable per-team mailbox store. Threads live under `<state>/<teamId>/` with
 * atomic `threads.json` and append-only `threads/<slug>.jsonl`. All writes for
 * a team serialize through an in-memory promise queue.
 */
export class MessengerStore {
  readonly homeDir: string;
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly cache = new Map<string, Record<string, ThreadMetadata>>();

  constructor(homeDir: string) {
    this.homeDir = homeDir;
    ensureStateDir(this.homeDir);
  }

  private teamDir(teamId: string): string {
    return join(this.homeDir, teamId);
  }

  private threadsJsonPath(teamId: string): string {
    return join(this.teamDir(teamId), "threads.json");
  }

  private threadMessagesPath(teamId: string, slug: string): string {
    return join(this.teamDir(teamId), "threads", `${slug}.jsonl`);
  }

  /** Team folders present on disk (each holds a threads.json). */
  private teamDirs(): string[] {
    let entries: string[];
    try {
      entries = readdirSync(this.homeDir);
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const entry of entries) {
      if (entry === "threads") continue;
      try {
        if (
          statSync(join(this.homeDir, entry)).isDirectory() &&
          existsSync(join(this.homeDir, entry, "threads.json"))
        ) {
          out.push(entry);
        }
      } catch {
        // Ignore unreadable entries.
      }
    }
    return out.sort();
  }

  private enqueue<T>(teamId: string, fn: () => Promise<T> | T): Promise<T> {
    const prev = this.queues.get(teamId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.queues.set(
      teamId,
      next.catch(() => undefined),
    );
    return next;
  }

  private ensureProjectFile(canonicalCwd: string): void {
    const projectFile = join(this.homeDir, "project.json");
    if (!existsSync(projectFile)) {
      writeJsonAtomic(projectFile, { cwd: canonicalCwd, createdAt: new Date().toISOString() });
    }
  }

  private ensureTeam(teamId: string, canonicalCwd: string): Record<string, ThreadMetadata> {
    const existing = this.cache.get(teamId);
    if (existing) return existing;

    const dir = this.teamDir(teamId);
    mkdirSync(join(dir, "threads"), { recursive: true });
    this.ensureProjectFile(canonicalCwd);
    const loaded = readJsonSafe<ThreadsFile>(this.threadsJsonPath(teamId));
    const map: Record<string, ThreadMetadata> = {};
    if (loaded?.threads) {
      for (const [slug, thread] of Object.entries(loaded.threads)) {
        map[slug] = { ...thread, home: thread.home ?? teamId };
      }
    }
    this.cache.set(teamId, map);
    return map;
  }

  private saveThreads(teamId: string, map: Record<string, ThreadMetadata>): void {
    writeJsonAtomic(this.threadsJsonPath(teamId), { threads: map });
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

  private readMessagesFromDisk(teamId: string, slug: string): ThreadMessage[] {
    const path = this.threadMessagesPath(teamId, slug);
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

  private matchTeamId(idPrefix: string): string | undefined {
    const dirs = this.teamDirs();
    if (dirs.includes(idPrefix)) return idPrefix;
    const matches = dirs.filter((d) => d.startsWith(idPrefix));
    return matches.length === 1 ? matches[0] : undefined;
  }

  private listQualifiedForms(slug: string, handle: string): string[] {
    const forms: string[] = [];
    for (const tid of this.teamDirs()) {
      const threads = this.ensureTeam(tid, "");
      const thread = threads[slug];
      if (thread && thread.participants.includes(handle)) {
        forms.push(`${slug}@${tid.slice(0, 8)}`);
      }
    }
    return forms.sort();
  }

  /**
   * Resolve a thread reference (`slug` or `slug@<team-id-prefix>`) to its home
   * team. A bare slug resolves in the caller's team first, then in the unique
   * other team where the handle participates. Anything else is an error that
   * lists the qualified forms when they exist.
   */
  private resolveRef(
    teamId: string,
    canonicalCwd: string,
    handle: string | undefined,
    ref: string,
    options: { readonly requireParticipant: boolean } = { requireParticipant: true },
  ): {
    readonly teamId: string;
    readonly thread: ThreadMetadata;
    readonly threads: Record<string, ThreadMetadata>;
  } {
    const at = ref.indexOf("@");
    const slug = (at < 0 ? ref : ref.slice(0, at)).replace(/^#/, "");
    const idPrefix = at < 0 ? undefined : ref.slice(at + 1);
    if (!slug) {
      throw new MessengerStoreError("NOT_FOUND", `Thread "${ref}" does not exist in this project.`);
    }

    const checkParticipant = (thread: ThreadMetadata): boolean => {
      if (!options.requireParticipant || !handle) return true;
      return thread.participants.includes(handle);
    };
    const forbidden = (thread: ThreadMetadata): MessengerStoreError | undefined => {
      if (options.requireParticipant && handle && !thread.participants.includes(handle)) {
        return new MessengerStoreError(
          "FORBIDDEN",
          `Agent "${handle}" is not a participant of thread "${thread.slug}".`,
        );
      }
      return undefined;
    };

    if (idPrefix === undefined) {
      const own = this.ensureTeam(teamId, canonicalCwd);
      const inOwn = own[slug];
      if (inOwn) {
        const denial = forbidden(inOwn);
        if (denial) throw denial;
        return { teamId, thread: inOwn, threads: own };
      }
      const matches: { teamId: string; thread: ThreadMetadata; threads: Record<string, ThreadMetadata> }[] =
        [];
      for (const tid of this.teamDirs()) {
        if (tid === teamId) continue;
        const threads = this.ensureTeam(tid, canonicalCwd);
        const thread = threads[slug];
        if (thread && checkParticipant(thread)) {
          matches.push({ teamId: tid, thread, threads });
        }
      }
      if (matches.length === 1 && matches[0]) {
        const denial = forbidden(matches[0].thread);
        if (denial) throw denial;
        return matches[0];
      }
      if (matches.length > 1) {
        const forms = matches.map((m) => `${slug}@${m.teamId.slice(0, 8)}`).sort();
        throw new MessengerStoreError(
          "NOT_FOUND",
          `Thread "${slug}" exists in multiple teams: ${forms.join(", ")}. Use slug@<id>.`,
        );
      }
      const forms = handle ? this.listQualifiedForms(slug, handle) : [];
      throw new MessengerStoreError(
        "NOT_FOUND",
        forms.length > 0
          ? `Thread "${slug}" does not exist in this project. Did you mean ${forms.join(", ")}?`
          : `Thread "${slug}" does not exist in this project.`,
      );
    }

    const matched = idPrefix ? this.matchTeamId(idPrefix) : undefined;
    if (!matched) {
      throw new MessengerStoreError("NOT_FOUND", `Thread "${ref}" does not exist in this project.`);
    }
    const threads = this.ensureTeam(matched, canonicalCwd);
    const existing = threads[slug];
    if (!existing) {
      throw new MessengerStoreError("NOT_FOUND", `Thread "${ref}" does not exist in this project.`);
    }
    const denial = forbidden(existing);
    if (denial) throw denial;
    return { teamId: matched, thread: existing, threads };
  }

  private collectThreads(
    teamId: string,
    canonicalCwd: string,
    handle: string,
    options: { readonly unreadOnly?: boolean; readonly includeResolved?: boolean },
  ): ThreadSummary[] {
    const threads = this.ensureTeam(teamId, canonicalCwd);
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
        home: teamId,
      });
    }
    return result;
  }

  async listThreads(
    teamId: string,
    canonicalCwd: string,
    handle: string,
    options: { readonly unreadOnly?: boolean; readonly includeResolved?: boolean } = {},
  ): Promise<ThreadSummary[]> {
    const result: ThreadSummary[] = [];
    for (const tid of [teamId, ...this.teamDirs().filter((t) => t !== teamId)]) {
      const partial = await this.enqueue(tid, () => this.collectThreads(tid, canonicalCwd, handle, options));
      result.push(...partial);
    }
    return result.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async createThread(
    teamId: string,
    canonicalCwd: string,
    creator: string,
    input: {
      readonly topic: string;
      readonly participants: readonly string[];
      readonly body: string;
    },
  ): Promise<{ readonly thread: ThreadMetadata; readonly message: ThreadMessage }> {
    return this.enqueue(teamId, () => {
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

      const threads = this.ensureTeam(teamId, canonicalCwd);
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
        home: teamId,
      };

      appendFileSync(this.threadMessagesPath(teamId, slug), `${JSON.stringify(message)}\n`, "utf8");
      threads[slug] = thread;
      this.saveThreads(teamId, threads);
      return { thread, message };
    });
  }

  async sendMessage(
    teamId: string,
    canonicalCwd: string,
    sender: string,
    threadRef: string,
    bodyText: string,
  ): Promise<{ readonly thread: ThreadMetadata; readonly message: ThreadMessage }> {
    const body = bodyText.trim();
    if (!body) {
      throw new MessengerStoreError("INVALID_INPUT", "Message body must not be empty.");
    }
    const resolved = this.resolveRef(teamId, canonicalCwd, sender, threadRef);
    return this.enqueue(resolved.teamId, () => {
      const threads = this.ensureTeam(resolved.teamId, canonicalCwd);
      const existing = threads[resolved.thread.slug];
      if (!existing) {
        throw new MessengerStoreError("NOT_FOUND", `Thread "${threadRef}" does not exist in this project.`);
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

      appendFileSync(
        this.threadMessagesPath(resolved.teamId, existing.slug),
        `${JSON.stringify(message)}\n`,
        "utf8",
      );
      threads[existing.slug] = updatedThread;
      this.saveThreads(resolved.teamId, threads);
      return { thread: updatedThread, message };
    });
  }

  async readThread(
    teamId: string,
    canonicalCwd: string,
    reader: string,
    threadRef: string,
    options: { readonly afterId?: number; readonly limit?: number; readonly advanceCursor?: boolean } = {},
  ): Promise<ReadThreadResult> {
    const resolved = this.resolveRef(teamId, canonicalCwd, reader, threadRef);
    return this.enqueue(resolved.teamId, () => {
      const threads = this.ensureTeam(resolved.teamId, canonicalCwd);
      const existing = threads[resolved.thread.slug];
      if (!existing) {
        throw new MessengerStoreError("NOT_FOUND", `Thread "${threadRef}" does not exist in this project.`);
      }

      const afterId = options.afterId ?? 0;
      const limit = Math.min(Math.max(options.limit ?? 50, 1), 100);
      const all = this.readMessagesFromDisk(resolved.teamId, existing.slug).filter((m) => m.id > afterId);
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
          threads[existing.slug] = updatedThread;
          this.saveThreads(resolved.teamId, threads);
        }
      }

      return { thread: updatedThread, messages: page, hasMore, nextAfterId };
    });
  }

  /** Read-only inspection for human `/messenger thread <ref>` — checks participation, never mutates cursors. */
  async inspectThread(
    teamId: string,
    canonicalCwd: string,
    reader: string,
    threadRef: string,
    limit = 50,
  ): Promise<{ readonly thread: ThreadMetadata; readonly messages: readonly ThreadMessage[] }> {
    const resolved = this.resolveRef(teamId, canonicalCwd, reader, threadRef);
    return this.enqueue(resolved.teamId, () => {
      const all = this.readMessagesFromDisk(resolved.teamId, resolved.thread.slug);
      const clamped = Math.min(Math.max(limit, 1), 200);
      return { thread: resolved.thread, messages: all.slice(-clamped) };
    });
  }

  async addParticipants(
    teamId: string,
    canonicalCwd: string,
    actor: string,
    threadRef: string,
    newParticipants: readonly string[],
  ): Promise<{ readonly thread: ThreadMetadata; readonly added: readonly string[] }> {
    const resolved = this.resolveRef(teamId, canonicalCwd, actor, threadRef);
    return this.enqueue(resolved.teamId, () => {
      const threads = this.ensureTeam(resolved.teamId, canonicalCwd);
      const existing = threads[resolved.thread.slug];
      if (!existing) {
        throw new MessengerStoreError("NOT_FOUND", `Thread "${threadRef}" does not exist in this project.`);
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
      threads[existing.slug] = updated;
      this.saveThreads(resolved.teamId, threads);
      return { thread: updated, added };
    });
  }

  async resolveThread(
    teamId: string,
    canonicalCwd: string,
    actor: string,
    threadRef: string,
  ): Promise<ThreadMetadata> {
    const resolved = this.resolveRef(teamId, canonicalCwd, actor, threadRef);
    return this.enqueue(resolved.teamId, () => {
      const threads = this.ensureTeam(resolved.teamId, canonicalCwd);
      const existing = threads[resolved.thread.slug];
      if (!existing) {
        throw new MessengerStoreError("NOT_FOUND", `Thread "${threadRef}" does not exist in this project.`);
      }
      if (existing.status === "resolved") return existing;
      const updated: ThreadMetadata = {
        ...existing,
        status: "resolved",
        updatedAt: new Date().toISOString(),
      };
      threads[existing.slug] = updated;
      this.saveThreads(resolved.teamId, threads);
      return updated;
    });
  }

  async getPendingNudges(
    teamId: string,
    canonicalCwd: string,
    handle: string,
    mode: "notified" | "offline" = "notified",
  ): Promise<PendingNudgeItem[]> {
    const items: PendingNudgeItem[] = [];
    for (const tid of [teamId, ...this.teamDirs().filter((t) => t !== teamId)]) {
      const partial = await this.enqueue(tid, () => {
        const threads = this.ensureTeam(tid, canonicalCwd);
        const found: PendingNudgeItem[] = [];
        for (const thread of Object.values(threads)) {
          if (!thread.participants.includes(handle)) continue;
          const cursor = this.cursorFor(thread, handle);
          const watermark = mode === "offline" ? cursor.read : cursor.notified;
          if (thread.latestMessageId <= watermark) continue;

          const unseen = this.readMessagesFromDisk(tid, thread.slug).filter(
            (m) => m.id > watermark && m.sender !== handle,
          );
          if (unseen.length === 0) continue;
          const senders = [...new Set(unseen.map((m) => m.sender))];
          found.push({
            thread: thread.slug,
            unreadCount: Math.max(0, thread.latestMessageId - cursor.read),
            senders,
            latestMessageId: thread.latestMessageId,
            ref: displayRef(thread.slug, tid, teamId),
          });
        }
        return found;
      });
      items.push(...partial);
    }
    return items;
  }

  async ackNotified(
    teamId: string,
    canonicalCwd: string,
    handle: string,
    acks: readonly { readonly thread: string; readonly latestMessageId: number }[],
  ): Promise<void> {
    if (acks.length === 0) return;
    for (const tid of [teamId, ...this.teamDirs().filter((t) => t !== teamId)]) {
      await this.enqueue(tid, () => {
        const threads = this.ensureTeam(tid, canonicalCwd);
        let dirty = false;
        for (const ack of acks) {
          const slug = ack.thread.split("@")[0] ?? ack.thread;
          const existing = threads[slug];
          if (!existing || !existing.participants.includes(handle)) continue;
          const prev = this.cursorFor(existing, handle);
          const nextNotified = Math.max(prev.notified, ack.latestMessageId);
          if (nextNotified !== prev.notified) {
            threads[slug] = {
              ...existing,
              cursors: {
                ...existing.cursors,
                [handle]: { read: prev.read, notified: nextNotified },
              },
            };
            dirty = true;
          }
        }
        if (dirty) this.saveThreads(tid, threads);
      });
    }
  }

  async getUnreadTotal(teamId: string, canonicalCwd: string, handle: string): Promise<number> {
    let total = 0;
    for (const tid of [teamId, ...this.teamDirs().filter((t) => t !== teamId)]) {
      const partial = await this.enqueue(tid, () => {
        const threads = this.ensureTeam(tid, canonicalCwd);
        let subtotal = 0;
        for (const thread of Object.values(threads)) {
          if (!thread.participants.includes(handle)) continue;
          const cursor = this.cursorFor(thread, handle);
          subtotal += Math.max(0, thread.latestMessageId - cursor.read);
        }
        return subtotal;
      });
      total += partial;
    }
    return total;
  }
}
