import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { telegramPlugin } from "../../../extensions/telegram/src/channel.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { createTestRegistry } from "../../test-utils/channel-plugins.js";

const mocks = vi.hoisted(() => ({
  dispatchChannelMessageAction: vi.fn(),
}));

vi.mock("../../channels/plugins/message-actions.js", async () => {
  const actual = await vi.importActual<typeof import("../../channels/plugins/message-actions.js")>(
    "../../channels/plugins/message-actions.js",
  );
  return {
    ...actual,
    dispatchChannelMessageAction: mocks.dispatchChannelMessageAction,
  };
});

import { runMessageAction } from "./message-action-runner.js";

const telegramConfig = {
  channels: {
    telegram: {
      botToken: "telegram-test",
    },
  },
} as OpenClawConfig;

describe("runMessageAction react targeting", () => {
  beforeEach(async () => {
    const { createPluginRuntime } = await import("../../plugins/runtime/index.js");
    const { setTelegramRuntime } = await import("../../../extensions/telegram/src/runtime.js");
    setTelegramRuntime(createPluginRuntime());
    setActivePluginRegistry(
      createTestRegistry([{ pluginId: "telegram", source: "test", plugin: telegramPlugin }]),
    );
    mocks.dispatchChannelMessageAction.mockResolvedValue({ handledBy: "plugin", payload: {} });
  });

  afterEach(() => {
    setActivePluginRegistry(createTestRegistry([]));
    mocks.dispatchChannelMessageAction.mockReset();
  });

  it("overrides a fabricated messageId with the triggering message", async () => {
    await runMessageAction({
      cfg: telegramConfig,
      action: "react",
      params: {
        channel: "telegram",
        // Agents are not shown message ids, so they guess one — it must be ignored.
        messageId: "99999",
        emoji: "👍",
      },
      toolContext: {
        currentChannelId: "telegram:123",
        currentMessageId: "456",
      },
      agentId: "main",
    });

    const call = mocks.dispatchChannelMessageAction.mock.calls[0]?.[0] as {
      action?: string;
      params?: Record<string, unknown>;
    };
    expect(call?.action).toBe("react");
    expect(call?.params?.messageId).toBe("456");
  });

  it("uses the triggering message when the agent omits messageId", async () => {
    await runMessageAction({
      cfg: telegramConfig,
      action: "react",
      params: {
        channel: "telegram",
        emoji: "👍",
      },
      toolContext: {
        currentChannelId: "telegram:123",
        currentMessageId: "456",
      },
      agentId: "main",
    });

    const call = mocks.dispatchChannelMessageAction.mock.calls[0]?.[0] as {
      params?: Record<string, unknown>;
    };
    expect(call?.params?.messageId).toBe("456");
  });

  it("keeps the supplied messageId when no triggering message is known", async () => {
    await runMessageAction({
      cfg: telegramConfig,
      action: "react",
      params: {
        channel: "telegram",
        target: "telegram:123",
        messageId: "777",
        emoji: "👍",
      },
      toolContext: {
        currentChannelId: "telegram:123",
      },
      agentId: "main",
    });

    const call = mocks.dispatchChannelMessageAction.mock.calls[0]?.[0] as {
      params?: Record<string, unknown>;
    };
    expect(call?.params?.messageId).toBe("777");
  });

  it("does not retarget a destructive delete", async () => {
    await runMessageAction({
      cfg: telegramConfig,
      action: "delete",
      params: {
        channel: "telegram",
        target: "telegram:123",
        messageId: "777",
      },
      toolContext: {
        currentChannelId: "telegram:123",
        currentMessageId: "456",
      },
      agentId: "main",
    });

    const call = mocks.dispatchChannelMessageAction.mock.calls[0]?.[0] as {
      params?: Record<string, unknown>;
    };
    expect(call?.params?.messageId).toBe("777");
  });
});
