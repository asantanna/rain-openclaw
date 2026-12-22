import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RunEmbeddedPiAgentParams } from "../../agents/pi-embedded-runner/run/params.js";

const deliverToCairn = vi.fn(() => true);

vi.mock("./bridge.js", () => ({
  deliverToCairn: (...args: unknown[]) => deliverToCairn(...args),
  isCairnConnected: () => true,
  sendToCairn: vi.fn(async () => ({ id: "reply", text: "ok" })),
}));

const { forwardToCairnOnPi } = await import("./forward.js");

function groupRun(overrides: Partial<RunEmbeddedPiAgentParams> = {}): RunEmbeddedPiAgentParams {
  return {
    sessionId: "session-1",
    sessionKey: "agent:cairn:telegram:group:-1001",
    agentId: "cairn",
    sessionFile: "/tmp/session.jsonl",
    workspaceDir: "/tmp/workspace",
    prompt: "hello",
    timeoutMs: 30_000,
    runId: "run-1",
    ...overrides,
  };
}

describe("Cairn repeater trusted relay identity", () => {
  beforeEach(() => {
    deliverToCairn.mockClear();
  });

  it("threads the gateway-authenticated source agent into the group frame", async () => {
    await forwardToCairnOnPi(
      groupRun({
        senderId: null,
        senderName: "Rain",
        senderIsOwner: false,
        relaySourceAgentId: "rain",
      }),
    );

    expect(deliverToCairn).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "hello",
        from: "Rain",
        senderId: null,
        senderIsOwner: false,
        relaySourceAgentId: "rain",
      }),
    );
  });
});
