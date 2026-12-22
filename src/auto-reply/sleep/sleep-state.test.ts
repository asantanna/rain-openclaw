import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  armSleep,
  claimWake,
  clearSleep,
  DEFAULT_HANDOFF_MAX_BYTES,
  markConsumed,
  markNoticeSent,
  readHandoff,
  readSleepState,
  resolveSleepPaths,
  SleepHandoffTooLargeError,
} from "./sleep-state.js";

let stateDir: string;
let seq = 0;
const AGENT = "rain";
const SESSION_KEY = "agent:rain:telegram:group:-5255152440";

function paths() {
  return resolveSleepPaths(AGENT, SESSION_KEY, { stateDir });
}

beforeEach(() => {
  stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "sleep-state-"));
});

afterEach(() => {
  fs.rmSync(stateDir, { recursive: true, force: true });
});

/** Deterministic, unique fresh-session id so tests can assert identity binding. */
function mint(): string {
  seq += 1;
  return `fresh-${seq}`;
}

describe("sleep-state layout", () => {
  it("hashes the session key out of the on-disk path", () => {
    const p = paths();
    expect(p.dir).toContain(path.join("sleep", AGENT));
    expect(p.dir).not.toContain("-5255152440");
    expect(p.dir).not.toContain("telegram");
  });

  it("writes private-perm files on POSIX", () => {
    const p = armAndPaths("hot handoff");
    if (process.platform === "win32") {
      return;
    }
    expect(fs.statSync(p.dir).mode & 0o777).toBe(0o700);
    expect(fs.statSync(p.statePath).mode & 0o777).toBe(0o600);
    expect(fs.statSync(p.handoffPath).mode & 0o777).toBe(0o600);
  });
});

function armAndPaths(handoff: string) {
  const p = paths();
  armSleep(p, handoff);
  return p;
}

describe("arm", () => {
  it("moves to ARMED on generation 1 and persists the handoff", () => {
    const p = paths();
    const st = armSleep(p, "first-handoff");
    expect(st.phase).toBe("armed");
    expect(st.generation).toBe(1);
    expect(st.noticeSent).toBe(false);
    expect(readHandoff(p)).toBe("first-handoff");
    expect(readSleepState(p)?.phase).toBe("armed");
  });

  it("rejects an oversized handoff before writing anything", () => {
    const p = paths();
    const huge = "x".repeat(DEFAULT_HANDOFF_MAX_BYTES + 1);
    expect(() => armSleep(p, huge)).toThrow(SleepHandoffTooLargeError);
    expect(readSleepState(p)).toBeNull();
    expect(readHandoff(p)).toBeNull();
  });

  it("accepts a handoff exactly at the cap", () => {
    const p = paths();
    const exact = "y".repeat(DEFAULT_HANDOFF_MAX_BYTES);
    expect(() => armSleep(p, exact)).not.toThrow();
    expect(readSleepState(p)?.handoffBytes).toBe(DEFAULT_HANDOFF_MAX_BYTES);
  });
});

describe("compare-and-claim", () => {
  it("lets exactly one caller win; the loser gets null", () => {
    const p = paths();
    armSleep(p, "h");
    const a = claimWake(p, mint);
    const b = claimWake(p, mint);
    expect(a).not.toBeNull();
    expect(b).toBeNull();
    const st = readSleepState(p);
    expect(st?.phase).toBe("claimed");
    expect(st?.freshSessionId).toBe(a?.freshSessionId);
  });

  it("blocks a claim when the generation lock already exists (simultaneous read of ARMED)", () => {
    const p = paths();
    const armed = armSleep(p, "h");
    // Simulate a concurrent winner that already created the generation lock,
    // while our caller also observed ARMED.
    fs.writeFileSync(path.join(p.dir, `claim-${armed.generation}.lock`), "");
    expect(claimWake(p, mint)).toBeNull();
    // State stays ARMED (we did not transition), no fresh session minted.
    expect(readSleepState(p)?.phase).toBe("armed");
  });

  it("returns null when not armed (nothing to claim)", () => {
    const p = paths();
    expect(claimWake(p, mint)).toBeNull(); // no state at all
    armSleep(p, "h");
    claimWake(p, mint); // -> claimed
    expect(claimWake(p, mint)).toBeNull(); // already claimed
  });
});

describe("courtesy notice latch", () => {
  it("flips exactly once", () => {
    const p = paths();
    armSleep(p, "h");
    expect(markNoticeSent(p)).toBe(true);
    expect(markNoticeSent(p)).toBe(false);
    expect(readSleepState(p)?.noticeSent).toBe(true);
  });
});

describe("consumption", () => {
  it("CLAIMED -> CONSUMED deletes the handoff and is idempotent", () => {
    const p = paths();
    armSleep(p, "h");
    const claim = claimWake(p, mint);
    expect(claim).not.toBeNull();
    const gen = claim!.generation;
    expect(readHandoff(p)).toBe("h"); // still present before consume
    expect(markConsumed(p, gen)).toBe(true);
    expect(readHandoff(p)).toBeNull(); // deleted only now
    expect(readSleepState(p)?.phase).toBe("consumed");
    expect(markConsumed(p, gen)).toBe(true); // idempotent
  });

  it("refuses a mismatched generation (stale retry cannot delete a newer handoff)", () => {
    const p = paths();
    armSleep(p, "old");
    const first = claimWake(p, mint)!;
    markConsumed(p, first.generation);
    // New sleep, new generation, new handoff.
    armSleep(p, "new");
    claimWake(p, mint);
    expect(markConsumed(p, first.generation)).toBe(false);
    expect(readHandoff(p)).toBe("new"); // untouched by the stale call
  });

  it("will not consume while still ARMED", () => {
    const p = paths();
    const st = armSleep(p, "h");
    expect(markConsumed(p, st.generation)).toBe(false);
    expect(readHandoff(p)).toBe("h");
  });
});

describe("crash recovery", () => {
  it("crash after CLAIM before CONSUME: handoff survives, re-claim blocked, bound session preserved", () => {
    const p = paths();
    armSleep(p, "hot");
    const claim = claimWake(p, mint)!;
    // --- simulate crash here (no markConsumed) ---
    const recovered = readSleepState(p);
    expect(recovered?.phase).toBe("claimed");
    expect(recovered?.freshSessionId).toBe(claim.freshSessionId); // durable binding
    expect(readHandoff(p)).toBe("hot"); // still injectable on resume
    // A new inbound message must NOT mint a second session.
    expect(claimWake(p, mint)).toBeNull();
    // Recovery completes cleanly once the resumed run persists.
    expect(markConsumed(p, claim.generation)).toBe(true);
    expect(readHandoff(p)).toBeNull();
  });

  it("re-arm after consume starts a fresh generation and claim namespace", () => {
    const p = paths();
    armSleep(p, "night1");
    const c1 = claimWake(p, mint)!;
    markConsumed(p, c1.generation);
    const st2 = armSleep(p, "night2");
    expect(st2.generation).toBe(2);
    expect(st2.phase).toBe("armed");
    const c2 = claimWake(p, mint);
    expect(c2).not.toBeNull();
    expect(c2?.generation).toBe(2);
    expect(c2?.freshSessionId).not.toBe(c1.freshSessionId);
  });

  it("tolerates a corrupt/partial state file as 'no sleep'", () => {
    const p = paths();
    fs.mkdirSync(p.dir, { recursive: true });
    fs.writeFileSync(p.statePath, "{ not json");
    expect(() => readSleepState(p)).toThrow(); // malformed JSON is surfaced
    fs.writeFileSync(p.statePath, JSON.stringify({ phase: "weird" }));
    expect(readSleepState(p)).toBeNull(); // unknown phase -> treated as absent
  });
});

describe("clear", () => {
  it("removes all sleep state for the session", () => {
    const p = paths();
    armSleep(p, "h");
    clearSleep(p);
    expect(readSleepState(p)).toBeNull();
    expect(readHandoff(p)).toBeNull();
  });
});
