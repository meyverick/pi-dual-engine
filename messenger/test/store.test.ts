import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectKeyForCwd } from "../src/project.ts";
import { MessengerStore, MessengerStoreError } from "../src/store.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-messenger-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("MessengerStore", () => {
  test("creates targeted threads, deduplicates slugs, and persists across store re-instantiation", async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    const { canonicalCwd, projectKey } = projectKeyForCwd(cwd);

    const store1 = new MessengerStore(home);
    const first = await store1.createThread(projectKey, canonicalCwd, "frontend", {
      topic: "UI offset issue",
      participants: ["backend", "qa"],
      body: "Seeing a 12px shift on narrow viewports.",
    });
    expect(first.thread.slug).toBe("ui-offset-issue");
    expect(first.thread.participants).toEqual(["frontend", "backend", "qa"]);
    expect(first.message.id).toBe(1);

    const second = await store1.createThread(projectKey, canonicalCwd, "frontend", {
      topic: "UI offset issue",
      participants: ["backend"],
      body: "Follow-up topic",
    });
    expect(second.thread.slug).toBe("ui-offset-issue-2");

    // Re-instantiate store from disk (simulating daemon restart)
    const store2 = new MessengerStore(home);
    const qaThreads = await store2.listThreads(projectKey, canonicalCwd, "qa");
    expect(qaThreads).toHaveLength(1);
    expect(qaThreads[0]?.slug).toBe("ui-offset-issue");
    expect(qaThreads[0]?.unreadCount).toBe(1);
  });

  test("enforces participant permissions, resolves threads, and separates read vs notified cursors", async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    const { canonicalCwd, projectKey } = projectKeyForCwd(cwd);

    const store = new MessengerStore(home);
    await store.createThread(projectKey, canonicalCwd, "frontend", {
      topic: "auth-schema",
      participants: ["backend"],
      body: "Message 1",
    });
    await store.sendMessage(projectKey, canonicalCwd, "frontend", "auth-schema", "Message 2");
    await store.sendMessage(projectKey, canonicalCwd, "frontend", "auth-schema", "Message 3");

    // Non-participant is denied
    await expect(store.readThread(projectKey, canonicalCwd, "qa", "auth-schema")).rejects.toBeInstanceOf(
      MessengerStoreError,
    );
    await expect(
      store.sendMessage(projectKey, canonicalCwd, "qa", "auth-schema", "Intruder"),
    ).rejects.toBeInstanceOf(MessengerStoreError);

    // Notification advances notified_cursor without clearing unread
    const pendingBefore = await store.getPendingNudges(projectKey, canonicalCwd, "backend");
    expect(pendingBefore).toEqual([
      { thread: "auth-schema", unreadCount: 3, senders: ["frontend"], latestMessageId: 3 },
    ]);
    await store.ackNotified(projectKey, canonicalCwd, "backend", [
      { thread: "auth-schema", latestMessageId: 3 },
    ]);

    expect(await store.getPendingNudges(projectKey, canonicalCwd, "backend")).toEqual([]);
    expect(await store.getUnreadTotal(projectKey, canonicalCwd, "backend")).toBe(3);

    // Paginated read advances read_cursor only through returned messages
    const page1 = await store.readThread(projectKey, canonicalCwd, "backend", "auth-schema", { limit: 2 });
    expect(page1.messages.map((m) => m.id)).toEqual([1, 2]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextAfterId).toBe(2);
    expect(await store.getUnreadTotal(projectKey, canonicalCwd, "backend")).toBe(1);

    const page2 = await store.readThread(projectKey, canonicalCwd, "backend", "auth-schema", {
      afterId: page1.nextAfterId ?? 0,
      limit: 2,
    });
    expect(page2.messages.map((m) => m.id)).toEqual([3]);
    expect(page2.hasMore).toBe(false);
    expect(await store.getUnreadTotal(projectKey, canonicalCwd, "backend")).toBe(0);

    // Add participant mid-discussion and resolve thread
    await store.addParticipants(projectKey, canonicalCwd, "backend", "auth-schema", ["qa"]);
    const resolved = await store.resolveThread(projectKey, canonicalCwd, "backend", "auth-schema");
    expect(resolved.status).toBe("resolved");
    expect(await store.listThreads(projectKey, canonicalCwd, "qa")).toEqual([]);
    expect((await store.listThreads(projectKey, canonicalCwd, "qa", { includeResolved: true })).length).toBe(
      1,
    );
  });
});
