export type ConversationErrorCode = "NOT_FOUND" | "FORBIDDEN" | "INVALID_INPUT";

export class ConversationStoreError extends Error {
  readonly code: ConversationErrorCode;

  constructor(code: ConversationErrorCode, message: string) {
    super(message);
    this.name = "ConversationStoreError";
    this.code = code;
  }
}

export type ConversationMessage = {
  readonly id: number;
  readonly sender: string;
  readonly body: string;
  readonly timestamp: string;
};

export type ConversationSummary = {
  readonly conversation: string;
  readonly participants: readonly string[];
  readonly messageCount: number;
  readonly unreadCount: number;
  readonly lastMessageAt: string;
};

export type PendingNudgeItem = {
  readonly conversation: string;
  readonly unreadCount: number;
  readonly latestMessageId: number;
  readonly senders: readonly string[];
};

export type ReadConversationResult = {
  readonly conversation: string;
  readonly participants: readonly string[];
  readonly messages: readonly ConversationMessage[];
  readonly hasMore: boolean;
  readonly nextAfterId: number;
};

export type InspectedConversation = {
  readonly conversation: string;
  readonly participants: readonly string[];
  readonly messages: readonly ConversationMessage[];
};

type ConversationRecord = {
  readonly slug: string;
  readonly participants: string[];
  readonly messages: ConversationMessage[];
  readonly readCursors: Map<string, number>;
  readonly notifiedCursors: Map<string, number>;
  updatedSeq: number;
};

export function normalizeConversationTopic(raw: string): string {
  const normalized = raw
    .trim()
    .replace(/^#+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
  if (!normalized) {
    throw new ConversationStoreError("INVALID_INPUT", "Conversation topic must contain letters or numbers.");
  }
  return normalized;
}

function defaultParticipantTopic(participants: readonly string[]): string {
  return [...new Set(participants)].sort((a, b) => a.localeCompare(b)).join("-");
}

/**
 * In-memory conversation store owned by Main's hub for the lifetime of a Pi session.
 */
export class ConversationStore {
  private readonly conversations = new Map<string, ConversationRecord>();
  private seq = 0;

  sendMessage(input: {
    readonly sender: string;
    readonly to: readonly string[];
    readonly body: string;
    readonly topic?: string;
    readonly nowIso?: string;
  }): {
    readonly conversation: string;
    readonly participants: readonly string[];
    readonly message: ConversationMessage;
  } {
    const body = input.body.trim();
    if (!body) {
      throw new ConversationStoreError("INVALID_INPUT", "Message body must not be empty.");
    }

    const recipients = [
      ...new Set(input.to.map((h) => h.trim()).filter((h) => h.length > 0 && h !== input.sender)),
    ];
    if (recipients.length === 0) {
      throw new ConversationStoreError(
        "INVALID_INPUT",
        "At least one recipient handle other than yourself is required.",
      );
    }

    const allParticipants = [input.sender, ...recipients];
    const slug =
      input.topic !== undefined && input.topic.trim().length > 0
        ? normalizeConversationTopic(input.topic)
        : defaultParticipantTopic(allParticipants);

    let record = this.conversations.get(slug);
    if (record) {
      if (!record.participants.includes(input.sender)) {
        throw new ConversationStoreError(
          "FORBIDDEN",
          `Conversation "#${slug}" already exists and @${input.sender} is not a participant.`,
        );
      }
      for (const recipient of recipients) {
        if (!record.participants.includes(recipient)) {
          record.participants.push(recipient);
          record.readCursors.set(recipient, 0);
          record.notifiedCursors.set(recipient, 0);
        }
      }
    } else {
      record = {
        slug,
        participants: [...allParticipants],
        messages: [],
        readCursors: new Map(allParticipants.map((p) => [p, 0])),
        notifiedCursors: new Map(allParticipants.map((p) => [p, 0])),
        updatedSeq: 0,
      };
      this.conversations.set(slug, record);
    }

    const message: ConversationMessage = {
      id: record.messages.length + 1,
      sender: input.sender,
      body: input.body,
      timestamp: input.nowIso ?? new Date().toISOString(),
    };
    record.messages.push(message);
    this.seq += 1;
    record.updatedSeq = this.seq;

    const senderRead = record.readCursors.get(input.sender) ?? 0;
    if (senderRead === message.id - 1) {
      record.readCursors.set(input.sender, message.id);
    }
    const senderNotified = record.notifiedCursors.get(input.sender) ?? 0;
    if (senderNotified === message.id - 1) {
      record.notifiedCursors.set(input.sender, message.id);
    }

    return {
      conversation: record.slug,
      participants: [...record.participants],
      message,
    };
  }

  private countUnreadInRecord(record: ConversationRecord, handle: string): number {
    const cursor = record.readCursors.get(handle) ?? 0;
    let count = 0;
    for (const msg of record.messages) {
      if (msg.id > cursor && msg.sender !== handle) {
        count += 1;
      }
    }
    return count;
  }

  getUnreadTotal(handle: string): number {
    let total = 0;
    for (const record of this.conversations.values()) {
      if (!record.participants.includes(handle)) continue;
      total += this.countUnreadInRecord(record, handle);
    }
    return total;
  }

  listConversations(handle: string): ConversationSummary[] {
    const items: { record: ConversationRecord; summary: ConversationSummary }[] = [];
    for (const record of this.conversations.values()) {
      if (!record.participants.includes(handle)) continue;
      const last = record.messages[record.messages.length - 1];
      items.push({
        record,
        summary: {
          conversation: record.slug,
          participants: [...record.participants],
          messageCount: record.messages.length,
          unreadCount: this.countUnreadInRecord(record, handle),
          lastMessageAt: last?.timestamp ?? "",
        },
      });
    }
    items.sort((a, b) => b.record.updatedSeq - a.record.updatedSeq);
    return items.map((item) => item.summary);
  }

  readConversation(
    handle: string,
    conversationRaw: string,
    options: { readonly afterId?: number; readonly limit?: number } = {},
  ): ReadConversationResult {
    const slug = normalizeConversationTopic(conversationRaw);
    const record = this.conversations.get(slug);
    if (!record) {
      throw new ConversationStoreError("NOT_FOUND", `Conversation "#${slug}" was not found.`);
    }
    if (!record.participants.includes(handle)) {
      throw new ConversationStoreError(
        "FORBIDDEN",
        `@${handle} is not a participant of conversation "#${slug}".`,
      );
    }

    const afterId = Math.max(0, options.afterId ?? 0);
    const limit = Math.min(100, Math.max(1, options.limit ?? 50));
    const matching = record.messages.filter((m) => m.id > afterId);
    const page = matching.slice(0, limit);
    const hasMore = matching.length > limit;
    const lastReturned = page[page.length - 1];
    const nextAfterId = lastReturned ? lastReturned.id : afterId;

    if (lastReturned) {
      const nextRead = Math.max(record.readCursors.get(handle) ?? 0, lastReturned.id);
      record.readCursors.set(handle, nextRead);
      const nextNotified = Math.max(record.notifiedCursors.get(handle) ?? 0, nextRead);
      record.notifiedCursors.set(handle, nextNotified);
    }

    return {
      conversation: record.slug,
      participants: [...record.participants],
      messages: page,
      hasMore,
      nextAfterId,
    };
  }

  getPendingNudges(handle: string): {
    readonly items: readonly PendingNudgeItem[];
    readonly unreadTotal: number;
  } {
    const items: PendingNudgeItem[] = [];
    for (const record of this.conversations.values()) {
      if (!record.participants.includes(handle)) continue;
      const notifiedCursor = record.notifiedCursors.get(handle) ?? 0;
      const fresh = record.messages.filter((m) => m.id > notifiedCursor && m.sender !== handle);
      if (fresh.length === 0) continue;
      const senders = [...new Set(fresh.map((m) => m.sender))];
      const latest = fresh[fresh.length - 1];
      if (!latest) continue;
      items.push({
        conversation: record.slug,
        unreadCount: this.countUnreadInRecord(record, handle),
        latestMessageId: latest.id,
        senders,
      });
    }
    return {
      items,
      unreadTotal: this.getUnreadTotal(handle),
    };
  }

  ackNotified(
    handle: string,
    acks: readonly { readonly conversation: string; readonly latestMessageId: number }[],
  ): void {
    for (const ack of acks) {
      const record = this.conversations.get(ack.conversation);
      if (!record || !record.participants.includes(handle)) continue;
      const current = record.notifiedCursors.get(handle) ?? 0;
      if (ack.latestMessageId > current) {
        record.notifiedCursors.set(handle, ack.latestMessageId);
      }
    }
  }

  /**
   * Read-only inspection for `/team` UI — never advances any LLM cursor.
   */
  inspectAllConversations(viewerHandle = "main"): ConversationSummary[] {
    const items: { record: ConversationRecord; summary: ConversationSummary }[] = [];
    for (const record of this.conversations.values()) {
      const last = record.messages[record.messages.length - 1];
      const unreadCount = record.participants.includes(viewerHandle)
        ? this.countUnreadInRecord(record, viewerHandle)
        : 0;
      items.push({
        record,
        summary: {
          conversation: record.slug,
          participants: [...record.participants],
          messageCount: record.messages.length,
          unreadCount,
          lastMessageAt: last?.timestamp ?? "",
        },
      });
    }
    items.sort((a, b) => b.record.updatedSeq - a.record.updatedSeq);
    return items.map((item) => item.summary);
  }

  inspectConversation(conversationRaw: string): InspectedConversation {
    const slug = normalizeConversationTopic(conversationRaw);
    const record = this.conversations.get(slug);
    if (!record) {
      throw new ConversationStoreError("NOT_FOUND", `Conversation "#${slug}" was not found.`);
    }
    return {
      conversation: record.slug,
      participants: [...record.participants],
      messages: [...record.messages],
    };
  }
}
