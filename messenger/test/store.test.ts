import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessengerStore, MessengerStoreError } from "../src/store.ts";
import { TeamRegistry, migrateLegacyThreads } from "../src/teams.ts";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-messenger-store-"));
  tempDirs.push(dir);
  return dir;
}

const TEAM_A = "aaaaaaaa-0000-4000-8000-000000000001";
const TEAM_B = "bbbbbbbb-0000-4000-8000-000000000002";

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe("MessengerStore", () => {
  test("creates targeted threads, deduplicates within a team, and persists across store re-instantiation", async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();

    const store1 = new MessengerStore(home);
    const first = await store1.createThread(TEAM_A, cwd, "frontend", {
      topic: "UI offset issue",
      participants: ["backend", "qa"],
      body: "Seeing a 12px shift on narrow viewports.",
    });
    expect(first.thread.slug).toBe("ui-offset-issue");
    expect(first.thread.home).toBe(TEAM_A);
    expect(first.thread.participants).toEqual(["frontend", "backend", "qa"]);
    expect(first.message.id).toBe(1);

    const second = await store1.createThread(TEAM_A, cwd, "frontend", {
      topic: "UI offset issue",
      participants: ["backend"],
      body: "Follow-up topic",
    });
    expect(second.thread.slug).toBe("ui-offset-issue-2");

    // Re-instantiate store from disk (simulating daemon restart)
    const store2 = new MessengerStore(home);
    const qaThreads = await store2.listThreads(TEAM_A, cwd, "qa");
    expect(qaThreads).toHaveLength(1);
    expect(qaThreads[0]?.slug).toBe("ui-offset-issue");
    expect(qaThreads[0]?.home).toBe(TEAM_A);
    expect(qaThreads[0]?.unreadCount).toBe(1);

    // Round-trip: reopened state equals what was written for the team folder.
    const raw = readFileSync(join(home, TEAM_A, "threads.json"), "utf8");
    const reopened = new MessengerStore(home);
    expect(await reopened.getUnreadTotal(TEAM_A, cwd, "qa")).toBe(1);
    expect(JSON.parse(raw).threads["ui-offset-issue"].home).toBe(TEAM_A);
  });

  test("the same slug in two teams yields two separate threads with team-local dedup", async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    const store = new MessengerStore(home);

    const inA = await store.createThread(TEAM_A, cwd, "frontend", {
      topic: "helloworld",
      participants: ["backend"],
      body: "Team A hello",
    });
    const inB = await store.createThread(TEAM_B, cwd, "other", {
      topic: "helloworld",
      participants: ["qa"],
      body: "Team B hello",
    });
    expect(inA.thread.slug).toBe("helloworld");
    expect(inB.thread.slug).toBe("helloworld");
    expect(inA.thread.home).toBe(TEAM_A);
    expect(inB.thread.home).toBe(TEAM_B);

    // Dedup stays inside each team.
    const inA2 = await store.createThread(TEAM_A, cwd, "frontend", {
      topic: "helloworld",
      participants: ["backend"],
      body: "Team A again",
    });
    expect(inA2.thread.slug).toBe("helloworld-2");
    const inB2 = await store.createThread(TEAM_B, cwd, "other", {
      topic: "helloworld",
      participants: ["qa"],
      body: "Team B again",
    });
    expect(inB2.thread.slug).toBe("helloworld-2");

    // Each team reads its own thread by bare slug (second creates landed in helloworld-2).
    const readA = await store.readThread(TEAM_A, cwd, "backend", "helloworld");
    expect(readA.messages.map((m) => m.body)).toEqual(["Team A hello"]);
    const readB = await store.readThread(TEAM_B, cwd, "qa", "helloworld");
    expect(readB.messages.map((m) => m.body)).toEqual(["Team B hello"]);
  });

  test("resolves slug@id references across teams and rejects ambiguous or unknown refs", async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    const store = new MessengerStore(home);

    await store.createThread(TEAM_A, cwd, "frontend", {
      topic: "shared",
      participants: ["backend", "rover"],
      body: "A",
    });
    await store.createThread(TEAM_B, cwd, "other", {
      topic: "shared",
      participants: ["rover"],
      body: "B",
    });

    // Qualified reference reaches the foreign team's thread.
    const viaRef = await store.readThread(TEAM_A, cwd, "rover", `shared@${TEAM_B.slice(0, 8)}`);
    expect(viaRef.messages.map((m) => m.body)).toEqual(["B"]);

    // Bare slug is ambiguous only when the caller's own team lacks it: rover
    // participates in both teams' threads, so resolving from a third team fails.
    const TEAM_C = "cccccccc-0000-4000-8000-000000000003";
    await expect(store.readThread(TEAM_C, cwd, "rover", "shared")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    try {
      await store.readThread(TEAM_C, cwd, "rover", "shared");
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toContain(`shared@${TEAM_A.slice(0, 8)}`);
      expect((error as Error).message).toContain(`shared@${TEAM_B.slice(0, 8)}`);
    }
    // From the caller's own team, the bare slug resolves locally without ambiguity.
    const ownRead = await store.readThread(TEAM_A, cwd, "rover", "shared");
    expect(ownRead.messages.map((m) => m.body)).toEqual(["A"]);

    // Unknown slug and unknown team prefix are not found.
    await expect(store.readThread(TEAM_A, cwd, "rover", "nope")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(store.readThread(TEAM_A, cwd, "rover", "shared@deadbeef")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });

    // Non-participant is denied even with a qualified reference.
    await expect(
      store.readThread(TEAM_A, cwd, "stranger", `shared@${TEAM_B.slice(0, 8)}`),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  test("handle-based unread counts and nudges include threads from every team", async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();
    const store = new MessengerStore(home);

    await store.createThread(TEAM_A, cwd, "frontend", {
      topic: "Thread A",
      participants: ["backend"],
      body: "A1",
    });
    await store.createThread(TEAM_B, cwd, "other", {
      topic: "Thread B",
      participants: ["backend"],
      body: "B1",
    });

    expect(await store.getUnreadTotal(TEAM_A, cwd, "backend")).toBe(2);

    const listed = await store.listThreads(TEAM_A, cwd, "backend", { includeResolved: true });
    expect(listed).toHaveLength(2);
    expect(listed.map((t) => t.home).sort()).toEqual([TEAM_A, TEAM_B].sort());

    const pending = await store.getPendingNudges(TEAM_A, cwd, "backend");
    expect(pending).toHaveLength(2);
    const refs = pending.map((p) => p.ref).sort();
    expect(refs).toContain("thread-a");
    expect(refs).toContain(`thread-b@${TEAM_B.slice(0, 8)}`);
  });

  test("moves a flat legacy layout once and its participants still read and reply", async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();

    // Pre-populate the pre-team flat layout (threads without a home).
    writeFileSync(
      join(home, "threads.json"),
      JSON.stringify({
        threads: {
          "old-topic": {
            slug: "old-topic",
            title: "Old topic",
            participants: ["frontend", "backend"],
            status: "open",
            createdAt: "2026-01-01T00:00:00.000Z",
            updatedAt: "2026-01-01T00:00:00.000Z",
            latestMessageId: 1,
            cursors: {
              frontend: { read: 1, notified: 1 },
              backend: { read: 0, notified: 0 },
            },
          },
        },
      }),
      "utf8",
    );
    mkdirSync(join(home, "threads"), { recursive: true });
    writeFileSync(
      join(home, "threads", "old-topic.jsonl"),
      `${JSON.stringify({ id: 1, sender: "frontend", body: "Hello", timestamp: "2026-01-01T00:00:00.000Z" })}\n`,
      "utf8",
    );

    const teams = new TeamRegistry(home);
    migrateLegacyThreads(home, teams);
    expect(existsSync(join(home, "threads.json"))).toBe(false);
    expect(existsSync(join(home, "legacy", "threads.json"))).toBe(true);
    expect(existsSync(join(home, "legacy", "threads", "old-topic.jsonl"))).toBe(true);

    // A second run is a no-op and never overwrites the moved threads.
    writeFileSync(join(home, "threads.json"), JSON.stringify({ threads: {} }), "utf8");
    migrateLegacyThreads(home, teams);
    expect(existsSync(join(home, "threads.json"))).toBe(true);
    const moved = JSON.parse(readFileSync(join(home, "legacy", "threads.json"), "utf8")) as {
      threads: Record<string, { home?: string; title?: string }>;
    };
    expect(moved.threads["old-topic"]?.home).toBe("legacy");

    const store = new MessengerStore(home);
    const read = await store.readThread("legacy", cwd, "backend", "old-topic");
    expect(read.messages.map((m) => m.body)).toEqual(["Hello"]);
    await store.sendMessage("legacy", cwd, "backend", "old-topic", "Reply from the moved thread");
    expect((await store.readThread("legacy", cwd, "frontend", "old-topic")).messages).toHaveLength(2);
  });

  test("enforces participant permissions, resolves threads, and separates read vs notified cursors", async () => {
    const home = makeTempDir();
    const cwd = makeTempDir();

    const store = new MessengerStore(home);
    await store.createThread(TEAM_A, cwd, "frontend", {
      topic: "auth-schema",
      participants: ["backend"],
      body: "Message 1",
    });
    await store.sendMessage(TEAM_A, cwd, "frontend", "auth-schema", "Message 2");
    await store.sendMessage(TEAM_A, cwd, "frontend", "auth-schema", "Message 3");

    // Non-participant is denied
    await expect(store.readThread(TEAM_A, cwd, "qa", "auth-schema")).rejects.toBeInstanceOf(
      MessengerStoreError,
    );
    await expect(store.sendMessage(TEAM_A, cwd, "qa", "auth-schema", "Intruder")).rejects.toBeInstanceOf(
      MessengerStoreError,
    );

    // Notification advances notified_cursor without clearing unread
    const pendingBefore = await store.getPendingNudges(TEAM_A, cwd, "backend");
    expect(pendingBefore).toEqual([
      {
        thread: "auth-schema",
        unreadCount: 3,
        senders: ["frontend"],
        latestMessageId: 3,
        ref: "auth-schema",
      },
    ]);
    await store.ackNotified(TEAM_A, cwd, "backend", [{ thread: "auth-schema", latestMessageId: 3 }]);

    expect(await store.getPendingNudges(TEAM_A, cwd, "backend")).toEqual([]);
    expect(await store.getUnreadTotal(TEAM_A, cwd, "backend")).toBe(3);

    // Paginated read advances read_cursor only through returned messages
    const page1 = await store.readThread(TEAM_A, cwd, "backend", "auth-schema", { limit: 2 });
    expect(page1.messages.map((m) => m.id)).toEqual([1, 2]);
    expect(page1.hasMore).toBe(true);
    expect(page1.nextAfterId).toBe(2);
    expect(await store.getUnreadTotal(TEAM_A, cwd, "backend")).toBe(1);

    const page2 = await store.readThread(TEAM_A, cwd, "backend", "auth-schema", {
      afterId: page1.nextAfterId ?? 0,
      limit: 2,
    });
    expect(page2.messages.map((m) => m.id)).toEqual([3]);
    expect(page2.hasMore).toBe(false);
    expect(await store.getUnreadTotal(TEAM_A, cwd, "backend")).toBe(0);

    // Add participant mid-discussion and resolve thread
    await store.addParticipants(TEAM_A, cwd, "backend", "auth-schema", ["qa"]);
    const resolved = await store.resolveThread(TEAM_A, cwd, "backend", "auth-schema");
    expect(resolved.status).toBe("resolved");
    expect(await store.listThreads(TEAM_A, cwd, "qa")).toEqual([]);
    expect((await store.listThreads(TEAM_A, cwd, "qa", { includeResolved: true })).length).toBe(1);
  });
});
