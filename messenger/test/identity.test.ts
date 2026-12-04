import { describe, expect, test } from "bun:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { IDENTITY_ENTRY_TYPE, parseAgentFromArgv, resolveRequestedHandle } from "../src/identity.ts";
import messengerExtension from "../src/index.ts";

describe("identity resolution and conflict-free flags", () => {
  test("parses --agent from argv without registering --agent flag on Pi", () => {
    expect(parseAgentFromArgv(["node", "pi", "--agent", "Backend"])).toBe("Backend");
    expect(parseAgentFromArgv(["node", "pi", "--agent=qa-bot"])).toBe("qa-bot");
    expect(parseAgentFromArgv(["node", "pi", "--print"])).toBeUndefined();

    const registeredFlags: string[] = [];
    const fakePi = {
      registerFlag(name: string) {
        registeredFlags.push(name);
      },
      registerMessageRenderer() {},
      registerToolRenderer() {},
      registerCommand() {},
      on() {},
      events: { on() {}, emit() {} },
    } as unknown as ExtensionAPI;

    messengerExtension(fakePi);
    expect(registeredFlags).toContain("messenger-agent");
    expect(registeredFlags).not.toContain("agent");
  });

  test("resolves handle in strict precedence order", () => {
    expect(
      resolveRequestedHandle({
        flagValue: "FlagAgent",
        env: { PI_AGENT_SLUG: "env-agent" },
        argv: ["--agent", "argv-agent"],
        sessionName: "session-name",
      }),
    ).toEqual({ handle: "flagagent", explicit: true });

    expect(
      resolveRequestedHandle({
        env: { PI_AGENT_SLUG: "env-agent" },
        argv: ["--agent", "argv-agent"],
        sessionName: "session-name",
      }),
    ).toEqual({ handle: "env-agent", explicit: true });

    expect(
      resolveRequestedHandle({
        env: {},
        argv: ["--agent", "argv-agent"],
        sessionName: "session-name",
      }),
    ).toEqual({ handle: "argv-agent", explicit: true });

    expect(
      resolveRequestedHandle({
        env: {},
        argv: [],
        branchEntries: [
          {
            type: "custom",
            id: "1",
            parentId: null,
            timestamp: "2026-01-01T00:00:00.000Z",
            customType: IDENTITY_ENTRY_TYPE,
            data: { handle: "persisted-slug" },
          },
        ],
        sessionName: "session-name",
      }),
    ).toEqual({ handle: "persisted-slug", explicit: true });

    expect(
      resolveRequestedHandle({
        env: {},
        argv: [],
        sessionName: "My Reviewer",
      }),
    ).toEqual({ handle: "my-reviewer", explicit: false });
  });
});
