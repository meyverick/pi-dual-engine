import { describe, expect, test } from "bun:test";
import {
  ConversationStore,
  ConversationStoreError,
  normalizeConversationTopic,
} from "../src/conversations.ts";

describe("ConversationStore", () => {
  test("auto-creates and continues conversations with normalized topics or deterministic participant keys", () => {
    const store = new ConversationStore();

    const first = store.sendMessage({
      sender: "main",
      to: ["backend"],
      topic: "Apply Plan #1!",
      body: "Implement the schema.",
    });
    expect(first.conversation).toBe("apply-plan-1");
    expect(first.participants).toEqual(["main", "backend"]);
    expect(first.message.id).toBe(1);

    const reply = store.sendMessage({
      sender: "backend",
      to: ["main"],
      topic: "apply-plan-1",
      body: "Schema migration complete.",
    });
    expect(reply.conversation).toBe("apply-plan-1");
    expect(reply.message.id).toBe(2);

    // Omitting topic falls back to deterministic sorted participant key
    const dm1 = store.sendMessage({
      sender: "main",
      to: ["frontend"],
      body: "Wire the form.",
    });
    const dm2 = store.sendMessage({
      sender: "frontend",
      to: ["main"],
      body: "Form wired.",
    });
    expect(dm1.conversation).toBe("frontend-main");
    expect(dm2.conversation).toBe("frontend-main");
    expect(dm2.message.id).toBe(2);
  });

  test("enforces participant privacy on send, read, and list", () => {
    const store = new ConversationStore();
    store.sendMessage({
      sender: "backend",
      to: ["frontend"],
      topic: "api-contract",
      body: "POST /orders returns { id }.",
    });

    expect(store.listConversations("qa")).toEqual([]);
    expect(() => store.readConversation("qa", "api-contract")).toThrow(ConversationStoreError);
    expect(() =>
      store.sendMessage({
        sender: "qa",
        to: ["backend"],
        topic: "api-contract",
        body: "Trying to hijack.",
      }),
    ).toThrow(ConversationStoreError);

    // An existing participant can invite an online peer into the conversation
    const invited = store.sendMessage({
      sender: "backend",
      to: ["frontend", "qa"],
      topic: "api-contract",
      body: "Looping in @qa for verification.",
    });
    expect(invited.participants).toEqual(["backend", "frontend", "qa"]);
    expect(store.readConversation("qa", "api-contract").messages).toHaveLength(2);
  });

  test("supports pagination and separates read_cursor from notified_cursor", () => {
    const store = new ConversationStore();
    for (let i = 1; i <= 5; i++) {
      store.sendMessage({
        sender: "main",
        to: ["backend"],
        topic: "wave-1",
        body: `Task ${i}`,
      });
    }

    // Sender is never self-nudged and has 0 unread
    expect(store.getPendingNudges("main").items).toEqual([]);
    expect(store.getUnreadTotal("main")).toBe(0);

    // Recipient sees 5 unread and 1 coalesced nudge item
    const pendingBefore = store.getPendingNudges("backend");
    expect(pendingBefore.unreadTotal).toBe(5);
    expect(pendingBefore.items).toEqual([
      {
        conversation: "wave-1",
        unreadCount: 5,
        latestMessageId: 5,
        senders: ["main"],
      },
    ]);

    // Acknowledging nudge advances notified_cursor without clearing unreadCount
    store.ackNotified("backend", [{ conversation: "wave-1", latestMessageId: 5 }]);
    expect(store.getPendingNudges("backend").items).toEqual([]);
    expect(store.getUnreadTotal("backend")).toBe(5);

    // Read-only human inspection never advances read_cursor
    expect(store.inspectConversation("wave-1").messages).toHaveLength(5);
    expect(store.getUnreadTotal("backend")).toBe(5);

    // Paginated read advances read_cursor only through last returned message
    const page1 = store.readConversation("backend", "wave-1", { afterId: 0, limit: 2 });
    expect(page1.messages.map((m) => m.id)).toEqual([1, 2]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextAfterId).toBe(2);
    expect(store.getUnreadTotal("backend")).toBe(3);

    const page2 = store.readConversation("backend", "#wave-1", { afterId: page1.nextAfterId, limit: 10 });
    expect(page2.messages.map((m) => m.id)).toEqual([3, 4, 5]);
    expect(page2.hasMore).toBe(false);
    expect(page2.nextAfterId).toBe(5);
    expect(store.getUnreadTotal("backend")).toBe(0);
  });

  test("rejects empty body, self-only recipients, unknown conversations, and invalid topics", () => {
    const store = new ConversationStore();
    expect(() => normalizeConversationTopic("###")).toThrow(ConversationStoreError);
    expect(() => store.sendMessage({ sender: "main", to: ["backend"], body: "   " })).toThrow(
      ConversationStoreError,
    );
    expect(() => store.sendMessage({ sender: "main", to: ["main"], body: "Hello me" })).toThrow(
      ConversationStoreError,
    );
    expect(() => store.readConversation("main", "missing")).toThrow(ConversationStoreError);
  });
});
