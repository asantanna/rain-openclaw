import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { finalizeSleepAfterRun, isSessionAsleep, sleepArmConfirmation } from "./sleep-bootstrap.js";
import {
  armSleep,
  claimWake,
  readHandoff,
  readSleepState,
  resolveSleepPaths,
} from "./sleep-state.js";
import { wakeSentinel } from "./sleep-wake.js";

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
});

/** Arm + claim; returns the claimed fresh session id + generation. */
function armAndClaim(handoff: string) {
  const paths = resolveSleepPaths(AGENT, KEY, { stateDir });
  armSleep(paths, handoff);
  const claim = claimWake(paths, () => "fresh-123");
  if (!claim) {
    throw new Error("claim failed");
  }
  return claim;
}

/** Write a fake persisted transcript file, optionally containing the sentinel. */
function writeTranscript(withSentinel: string | null): string {
  const p = path.join(stateDir, "transcript.jsonl");
  const body = withSentinel
    ? `{"role":"user","content":"...${withSentinel}... the message that woke you"}\n`
    : `{"role":"user","content":"just an ordinary message"}\n`;
  fs.writeFileSync(p, body);
  return p;
}

describe("finalizeSleepAfterRun (transcript-proof interlock)", () => {
  it("consumes once the handoff sentinel is PROVEN in the persisted transcript", () => {
    const claim = armAndClaim("hot");
    const paths = resolveSleepPaths(AGENT, KEY, { stateDir });
    const transcriptPath = writeTranscript(wakeSentinel(claim.generation));
    expect(readHandoff(paths)).toBe("hot");
    finalizeSleepAfterRun({
      cfg: ENABLED,
      sessionKey: KEY,
      sessionId: claim.freshSessionId,
      transcriptPath,
    });
    expect(readSleepState(paths)?.phase).toBe("consumed");
    expect(readHandoff(paths)).toBeNull();
  });

  it("INTERLOCK: refuses to consume when the sentinel is absent (handoff preserved)", () => {
    const claim = armAndClaim("hot");
    const paths = resolveSleepPaths(AGENT, KEY, { stateDir });
    const transcriptPath = writeTranscript(null); // no sentinel => not proven
    finalizeSleepAfterRun({
      cfg: ENABLED,
      sessionKey: KEY,
      sessionId: claim.freshSessionId,
      transcriptPath,
    });
    expect(readSleepState(paths)?.phase).toBe("claimed"); // NOT consumed
    expect(readHandoff(paths)).toBe("hot"); // survives
  });

  it("INTERLOCK: a wrong-generation sentinel does not count", () => {
    const claim = armAndClaim("hot");
    const paths = resolveSleepPaths(AGENT, KEY, { stateDir });
    const transcriptPath = writeTranscript(wakeSentinel(claim.generation + 1)); // wrong gen
    finalizeSleepAfterRun({
      cfg: ENABLED,
      sessionKey: KEY,
      sessionId: claim.freshSessionId,
      transcriptPath,
    });
    expect(readSleepState(paths)?.phase).toBe("claimed");
  });

  it("is a no-op when disabled, on a mismatched session, or with a missing transcript", () => {
    const claim = armAndClaim("hot");
    const paths = resolveSleepPaths(AGENT, KEY, { stateDir });
    const good = writeTranscript(wakeSentinel(claim.generation));
    finalizeSleepAfterRun({
      cfg: DISABLED,
      sessionKey: KEY,
      sessionId: claim.freshSessionId,
      transcriptPath: good,
    });
    expect(readSleepState(paths)?.phase).toBe("claimed");
    finalizeSleepAfterRun({
      cfg: ENABLED,
      sessionKey: KEY,
      sessionId: "wrong",
      transcriptPath: good,
    });
    expect(readSleepState(paths)?.phase).toBe("claimed");
    finalizeSleepAfterRun({
      cfg: ENABLED,
      sessionKey: KEY,
      sessionId: claim.freshSessionId,
      transcriptPath: "/no/such/file",
    });
    expect(readSleepState(paths)?.phase).toBe("claimed"); // unreadable => fail-safe, keep
  });
});

describe("isSessionAsleep (beat-suppression guard)", () => {
  it("true only when enabled AND armed", () => {
    const paths = resolveSleepPaths(AGENT, KEY, { stateDir });
    armSleep(paths, "hot");
    expect(isSessionAsleep(ENABLED, KEY)).toBe(true);
    expect(isSessionAsleep(DISABLED, KEY)).toBe(false);
  });

  it("false once claimed, with no state, or a non-live key", () => {
    const paths = resolveSleepPaths(AGENT, KEY, { stateDir });
    expect(isSessionAsleep(ENABLED, KEY)).toBe(false);
    armSleep(paths, "hot");
    claimWake(paths, () => "fresh-x");
    expect(isSessionAsleep(ENABLED, KEY)).toBe(false);
    expect(isSessionAsleep(ENABLED, "agent:rain:cron:journal")).toBe(false);
    expect(isSessionAsleep(ENABLED, undefined)).toBe(false);
  });
});

describe("sleepArmConfirmation", () => {
  it("returns the confirmation when sleep was armed during this turn", () => {
    const before = Date.now() - 1;
    const paths = resolveSleepPaths(AGENT, KEY, { stateDir });
    armSleep(paths, "hot");
    const msg = sleepArmConfirmation({ cfg: ENABLED, sessionKey: KEY, armedSinceMs: before });
    expect(msg).toContain("asleep");
    // Names the sleeper so two agents sleeping within the 60s Telegram
    // outbound-dedup window produce distinct text (no hash collision).
    expect(msg).toContain(AGENT);
  });

  it("is undefined when sleep was armed BEFORE this turn", () => {
    const paths = resolveSleepPaths(AGENT, KEY, { stateDir });
    armSleep(paths, "hot");
    const after = Date.now() + 10_000; // turn "started" after the arm
    expect(
      sleepArmConfirmation({ cfg: ENABLED, sessionKey: KEY, armedSinceMs: after }),
    ).toBeUndefined();
  });

  it("is undefined when disabled or not armed", () => {
    const paths = resolveSleepPaths(AGENT, KEY, { stateDir });
    armSleep(paths, "hot");
    expect(
      sleepArmConfirmation({ cfg: DISABLED, sessionKey: KEY, armedSinceMs: 0 }),
    ).toBeUndefined();
    claimWake(paths, () => "fresh-y"); // -> claimed, no longer armed
    expect(
      sleepArmConfirmation({ cfg: ENABLED, sessionKey: KEY, armedSinceMs: 0 }),
    ).toBeUndefined();
  });
});
