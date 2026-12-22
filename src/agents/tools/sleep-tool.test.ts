import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import {
  readHandoff,
  readSleepState,
  resolveSleepPaths,
} from "../../auto-reply/sleep/sleep-state.js";
import { createSleepTool, SLEEP_GOODNIGHT } from "./sleep-tool.js";

let stateDir: string;
const LIVE_KEY = "agent:rain:telegram:group:-5255152440";

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-tool-"));
  process.env.OPENCLAW_STATE_DIR = stateDir;
});

afterEach(() => {
  delete process.env.OPENCLAW_STATE_DIR;
  fs.rmSync(stateDir, { recursive: true, force: true });
});

function enabledConfig(): OpenClawConfig {
  return { agents: { list: [{ id: "rain", sleep: { enabled: true } }] } } as OpenClawConfig;
}

async function run(tool: ReturnType<typeof createSleepTool>, handoff: string) {
  const res = await tool.execute("call-1", { handoff });
  return res.details as {
    ok: boolean;
    asleep?: boolean;
    terminal?: boolean;
    message?: string;
    error?: string;
  };
}

describe("createSleepTool", () => {
  it("arms sleep and returns the fixed goodnight from a live session", async () => {
    const tool = createSleepTool({ agentSessionKey: LIVE_KEY, config: enabledConfig() });
    const out = await run(tool, "settled: shipped X\nfirst-next-step: Y");
    expect(out.ok).toBe(true);
    expect(out.asleep).toBe(true);
    expect(out.terminal).toBe(true);
    expect(out.message).toBe(SLEEP_GOODNIGHT);
    const paths = resolveSleepPaths("rain", LIVE_KEY, { stateDir });
    expect(readSleepState(paths)?.phase).toBe("armed");
    expect(readHandoff(paths)).toContain("first-next-step");
  });

  it("refuses when sleep is not enabled for the agent (writes no state)", async () => {
    const tool = createSleepTool({
      agentSessionKey: LIVE_KEY,
      config: { agents: { list: [{ id: "rain" }] } } as OpenClawConfig,
    });
    const out = await run(tool, "hot");
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/not enabled/i);
    expect(readSleepState(resolveSleepPaths("rain", LIVE_KEY, { stateDir }))).toBeNull();
  });

  it("refuses from a non-live (cron) session", async () => {
    const cronKey = "agent:rain:cron:journal-daily-rain";
    const tool = createSleepTool({ agentSessionKey: cronKey, config: enabledConfig() });
    const out = await run(tool, "hot");
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/live conversation/i);
    expect(readSleepState(resolveSleepPaths("rain", cronKey, { stateDir }))).toBeNull();
  });

  it("rejects an oversized handoff with a clear error (no state written)", async () => {
    const config = {
      agents: { list: [{ id: "rain", sleep: { enabled: true, handoffMaxBytes: 32 } }] },
    } as OpenClawConfig;
    const tool = createSleepTool({ agentSessionKey: LIVE_KEY, config });
    const out = await run(tool, "x".repeat(64));
    expect(out.ok).toBe(false);
    expect(out.error).toMatch(/too large/i);
    expect(readSleepState(resolveSleepPaths("rain", LIVE_KEY, { stateDir }))).toBeNull();
  });
});
