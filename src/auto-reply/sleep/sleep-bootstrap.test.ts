import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { DEFAULT_SLEEP_HANDOFF_FILENAME } from "../../agents/workspace.js";
import {
  clearInternalHooks,
  createInternalHookEvent,
  triggerInternalHook,
} from "../../hooks/internal-hooks.js";
import {
  finalizeSleepAfterRun,
  isSessionAsleep,
  registerSleepBootstrapHook,
  sleepBootstrapHandler,
} from "./sleep-bootstrap.js";
import {
  armSleep,
  claimWake,
  readHandoff,
  readSleepState,
  resolveSleepPaths,
} from "./sleep-state.js";

let stateDir: string;
const AGENT = "rain";
const KEY = "agent:rain:telegram:group:-5255152440";

const ENABLED = { agents: { list: [{ id: "rain", sleep: { enabled: true } }] } } as OpenClawConfig;
const DISABLED = { agents: { list: [{ id: "rain" }] } } as OpenClawConfig;

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-boot-"));
  process.env.OPENCLAW_STATE_DIR = stateDir;
});
afterEach(() => {
  delete process.env.OPENCLAW_STATE_DIR;
  fs.rmSync(stateDir, { recursive: true, force: true });
  clearInternalHooks();
});

/** Arm + claim; returns the claimed fresh session id. */
function armAndClaim(handoff: string): string {
  const paths = resolveSleepPaths(AGENT, KEY, { stateDir });
  armSleep(paths, handoff);
  const claim = claimWake(paths, () => "fresh-123");
  if (!claim) {
    throw new Error("claim failed");
  }
  return claim.freshSessionId;
}

function bootstrapEvent(sessionId: string, cfg: OpenClawConfig) {
  return createInternalHookEvent("agent", "bootstrap", KEY, {
    workspaceDir: "/tmp/ws",
    bootstrapFiles: [],
    cfg,
    sessionKey: KEY,
    sessionId,
    agentId: AGENT,
  });
}

describe("sleepBootstrapHandler", () => {
  it("injects the handoff on the matching freshly-woken session", () => {
    const fresh = armAndClaim("settled: X\nfirst-next-step: Y");
    const event = bootstrapEvent(fresh, ENABLED);
    sleepBootstrapHandler(event);
    const files = event.context.bootstrapFiles as Array<{ name: string; content?: string }>;
    expect(files).toHaveLength(1);
    expect(files[0]?.name).toBe(DEFAULT_SLEEP_HANDOFF_FILENAME);
    expect(files[0]?.content).toContain("first-next-step: Y");
    expect(files[0]?.content).toContain("Handoff from your last session");
  });

  it("does nothing when sleep is disabled", () => {
    const fresh = armAndClaim("hot");
    const event = bootstrapEvent(fresh, DISABLED);
    sleepBootstrapHandler(event);
    expect(event.context.bootstrapFiles).toHaveLength(0);
  });

  it("does nothing for a different session id (not the claimed wake)", () => {
    armAndClaim("hot");
    const event = bootstrapEvent("some-other-session", ENABLED);
    sleepBootstrapHandler(event);
    expect(event.context.bootstrapFiles).toHaveLength(0);
  });

  it("does nothing once consumed", () => {
    const fresh = armAndClaim("hot");
    finalizeSleepAfterRun({
      cfg: ENABLED,
      sessionKey: KEY,
      sessionId: fresh,
      injectedHandoff: true,
    });
    const event = bootstrapEvent(fresh, ENABLED);
    sleepBootstrapHandler(event);
    expect(event.context.bootstrapFiles).toHaveLength(0);
  });
});

describe("finalizeSleepAfterRun", () => {
  it("consumes the claimed wake and deletes the handoff (with injection proof)", () => {
    const fresh = armAndClaim("hot");
    const paths = resolveSleepPaths(AGENT, KEY, { stateDir });
    expect(readHandoff(paths)).toBe("hot");
    finalizeSleepAfterRun({
      cfg: ENABLED,
      sessionKey: KEY,
      sessionId: fresh,
      injectedHandoff: true,
    });
    expect(readSleepState(paths)?.phase).toBe("consumed");
    expect(readHandoff(paths)).toBeNull();
  });

  it("INTERLOCK: refuses to consume without injection proof (handoff preserved)", () => {
    const fresh = armAndClaim("hot");
    const paths = resolveSleepPaths(AGENT, KEY, { stateDir });
    finalizeSleepAfterRun({
      cfg: ENABLED,
      sessionKey: KEY,
      sessionId: fresh,
      injectedHandoff: false,
    });
    expect(readSleepState(paths)?.phase).toBe("claimed"); // NOT consumed
    expect(readHandoff(paths)).toBe("hot"); // handoff survives for a later turn
  });

  it("is a no-op when disabled or on a mismatched session", () => {
    const fresh = armAndClaim("hot");
    const paths = resolveSleepPaths(AGENT, KEY, { stateDir });
    finalizeSleepAfterRun({
      cfg: DISABLED,
      sessionKey: KEY,
      sessionId: fresh,
      injectedHandoff: true,
    });
    expect(readSleepState(paths)?.phase).toBe("claimed"); // untouched
    finalizeSleepAfterRun({
      cfg: ENABLED,
      sessionKey: KEY,
      sessionId: "wrong",
      injectedHandoff: true,
    });
    expect(readSleepState(paths)?.phase).toBe("claimed"); // untouched
    expect(readHandoff(paths)).toBe("hot");
  });
});

describe("registerSleepBootstrapHook (clear-safe, idempotent)", () => {
  async function fireBootstrap(fresh: string) {
    const event = bootstrapEvent(fresh, ENABLED);
    await triggerInternalHook(event);
    return event.context.bootstrapFiles as unknown[];
  }

  it("registers so the handler fires via the hook registry", async () => {
    const fresh = armAndClaim("hot");
    registerSleepBootstrapHook();
    expect(await fireBootstrap(fresh)).toHaveLength(1);
  });

  it("is idempotent — double registration injects exactly once (no duplicate)", async () => {
    const fresh = armAndClaim("hot");
    registerSleepBootstrapHook();
    registerSleepBootstrapHook();
    expect(await fireBootstrap(fresh)).toHaveLength(1);
  });

  it("survives clearInternalHooks when re-registered after the clear (the shipped bug)", async () => {
    const fresh = armAndClaim("hot");
    registerSleepBootstrapHook();
    clearInternalHooks(); // what the gateway startup hook-loader does
    expect(await fireBootstrap(fresh)).toHaveLength(0); // wiped
    registerSleepBootstrapHook(); // must re-register AFTER the clear
    expect(await fireBootstrap(fresh)).toHaveLength(1); // restored
  });
});

describe("isSessionAsleep (beat-suppression guard)", () => {
  it("true only when enabled AND armed", () => {
    const paths = resolveSleepPaths(AGENT, KEY, { stateDir });
    armSleep(paths, "hot"); // ARMED
    expect(isSessionAsleep(ENABLED, KEY)).toBe(true);
    expect(isSessionAsleep(DISABLED, KEY)).toBe(false); // disabled -> never asleep
  });

  it("false once claimed/consumed, and with no state or a non-live key", () => {
    const paths = resolveSleepPaths(AGENT, KEY, { stateDir });
    expect(isSessionAsleep(ENABLED, KEY)).toBe(false); // no state
    armSleep(paths, "hot");
    claimWake(paths, () => "fresh-x"); // -> claimed
    expect(isSessionAsleep(ENABLED, KEY)).toBe(false); // claimed is not "asleep"
    expect(isSessionAsleep(ENABLED, "agent:rain:cron:journal")).toBe(false); // non-live key
    expect(isSessionAsleep(ENABLED, undefined)).toBe(false);
  });
});
