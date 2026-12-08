import { describe, expect, test } from "bun:test";
import { reconnectDelayMs, TeamWorkerClient } from "../src/worker-client.ts";

const encoder = new TextEncoder();

function endingResponse(frames: string[] = []): Response {
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    }),
    { status: 200 },
  );
}

function hangingResponse(): { response: Response; close: () => void } {
  let close = (): void => {};
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        close = () => controller.close();
      },
    }),
    { status: 200 },
  );
  return { response, close };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for condition");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const baseOptions = {
  hubUrl: "http://127.0.0.1:1",
  token: "token",
  sessionId: "session",
  handle: "worker",
  reconnectBaseMs: 1,
  reconnectMaxMs: 2,
} as const;

describe("TeamWorkerClient reconnect", () => {
  test("reconnects after the event stream ends and reports the reconnect", async () => {
    let calls = 0;
    let reconnected = 0;
    const second = hangingResponse();
    const client = await TeamWorkerClient.connect({
      ...baseOptions,
      fetchFn: async () => {
        calls += 1;
        if (calls === 1) {
          return endingResponse([
            'event: message_created\ndata: {"type":"message_created","conversation":"c","sender":"main","messageId":1,"participants":["main","worker"]}\n\n',
          ]);
        }
        return second.response;
      },
      onReconnect: () => {
        reconnected += 1;
      },
    });

    await waitFor(() => reconnected === 1);
    expect(calls).toBe(2);
    client.close();
    second.close();
  });

  test("does not reconnect after close", async () => {
    let calls = 0;
    let reconnected = 0;
    const client = await TeamWorkerClient.connect({
      ...baseOptions,
      fetchFn: async () => {
        calls += 1;
        return endingResponse();
      },
      onReconnect: () => {
        reconnected += 1;
      },
    });

    await waitFor(() => reconnected >= 1);
    client.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const callsAfterClose = calls;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls).toBe(callsAfterClose);
  });

  test("backoff grows to the cap", () => {
    expect(reconnectDelayMs(0, 250, 5_000)).toBe(250);
    expect(reconnectDelayMs(4, 250, 5_000)).toBe(4_000);
    expect(reconnectDelayMs(10, 250, 5_000)).toBe(5_000);
  });
});
