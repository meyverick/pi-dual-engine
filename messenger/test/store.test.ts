import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

  test("stores threads.json, project.json, and messages flat in the state directory", async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    const { canonicalCwd, projectKey } = projectKeyForCwd(cwd);

    const store = new MessengerStore(home);
    await store.createThread(projectKey, canonicalCwd, "frontend", {
      topic: "Flat layout",
      participants: ["backend"],
      body: "Hello",
    });

    expect(existsSync(join(home, "threads.json"))).toBe(true);
    expect(existsSync(join(home, "project.json"))).toBe(true);
    expect(existsSync(join(home, "threads", "flat-layout.jsonl"))).toBe(true);
    expect(existsSync(join(home, "projects"))).toBe(false);
  });

  test("two state directories never see each other's threads", async () => {
    const homeA = makeTempDir();
    const homeB = makeTempDir();
    const cwdA = makeTempDir();
    const cwdB = makeTempDir();
    const a = projectKeyForCwd(cwdA);
    const b = projectKeyForCwd(cwdB);

    const storeA = new MessengerStore(homeA);
    const storeB = new MessengerStore(homeB);
    await storeA.createThread(a.projectKey, a.canonicalCwd, "frontend", {
      topic: "Project A thread",
      participants: ["backend"],
      body: "A",
    });
    await storeB.createThread(b.projectKey, b.canonicalCwd, "frontend", {
      topic: "Project B thread",
      participants: ["backend"],
      body: "B",
    });

    expect(
      await storeA.listThreads(a.projectKey, a.canonicalCwd, "backend", { includeResolved: true }),
    ).toHaveLength(1);
    expect(
      await storeB.listThreads(b.projectKey, b.canonicalCwd, "backend", { includeResolved: true }),
    ).toHaveLength(1);
    const rawA = readFileSync(join(homeA, "threads.json"), "utf8");
    const rawB = readFileSync(join(homeB, "threads.json"), "utf8");
    expect(rawA).not.toContain("project-b-thread");
    expect(rawB).not.toContain("project-a-thread");
  });

  test("ignores a pre-populated legacy global mailbox layout", async () => {
    const root = makeTempDir();
    const home = join(root, "state");
    const legacyHome = join(root, "legacy", "projects", "deadbeef");
    mkdirSync(join(legacyHome, "threads"), { recursive: true });
    const legacyThreads = join(legacyHome, "threads.json");
    writeFileSync(legacyThreads, JSON.stringify({ threads: { ghost: { slug: "ghost" } } }, null, 2), "utf8");
    const before = readFileSync(legacyThreads, "utf8");

    const cwd = makeTempDir();
    const { canonicalCwd, projectKey } = projectKeyForCwd(cwd);
    const store = new MessengerStore(home);
    expect(await store.listThreads(projectKey, canonicalCwd, "frontend")).toEqual([]);
    expect(readFileSync(legacyThreads, "utf8")).toBe(before);
    expect(existsSync(join(home, "projects"))).toBe(false);
  });
});
