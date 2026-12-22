import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { resolveStateDir } from "../../config/paths.js";

/**
 * Durable state machine for the Sleep tool (see
 * rain-docs/decisions/2026-12-20_sleep-tool-proposal.md).
 *
 *   ARMED  ──claim (exactly one caller)──▶  CLAIMED(generation, freshSessionId)
 *          ──run + transcript persist──▶  CONSUMED
 *
 * This module is the load-bearing core and is deliberately self-contained: it
 * owns the on-disk layout, the compare-and-claim primitive, the handoff size
 * cap, and private file permissions. Nothing in the runtime calls it until the
 * sleep feature is wired in behind its disabled-by-default flag, so importing or
 * exercising it has no observable effect on a running agent.
 *
 * On-disk layout (outside every workspace, so deploys and the agents can't step
 * on it), private to the owner:
 *
 *   <stateDir>/sleep/<agentId>/<hashedSessionKey>/
 *       state.json           the phase + generation + bound freshSessionId
 *       handoff.md           the HOT handoff text (removed on CONSUMED)
 *       claim-<gen>.lock     O_EXCL claim token, one per generation
 *
 * The session key is hashed into the path so channel identifiers (phone
 * numbers, group ids) never appear on the filesystem.
 */

export type SleepPhase = "armed" | "claimed" | "consumed";

export interface SleepState {
  phase: SleepPhase;
  /** Monotonic per-(agent,session) counter; a fresh arm starts a new generation. */
  generation: number;
  armedAt: number;
  handoffBytes: number;
  /** One-shot: whether the first grace-window courtesy notice has been sent. */
  noticeSent: boolean;
  /** The fresh session minted by the single winning wake; bound at CLAIMED. */
  freshSessionId?: string;
  claimedAt?: number;
  consumedAt?: number;
}

export interface SleepPaths {
  dir: string;
  statePath: string;
  handoffPath: string;
}

/**
 * Modest hard cap on the handoff. It must be a deliberate HOT-only distillation,
 * never an escape hatch for dragging the whole (possibly poisoned) context
 * across the sleep boundary.
 */
export const DEFAULT_HANDOFF_MAX_BYTES = 16 * 1024;

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

export class SleepHandoffTooLargeError extends Error {
  readonly bytes: number;
  readonly maxBytes: number;
  constructor(bytes: number, maxBytes: number) {
    super(`sleep handoff is ${bytes} bytes, over the ${maxBytes}-byte cap`);
    this.name = "SleepHandoffTooLargeError";
    this.bytes = bytes;
    this.maxBytes = maxBytes;
  }
}

function hashSessionKey(sessionKey: string): string {
  return crypto.createHash("sha256").update(sessionKey).digest("hex").slice(0, 40);
}

/** Keep agent ids filesystem-safe without losing readability for the common case. */
function safeAgentId(agentId: string): string {
  const cleaned = agentId.replace(/[^A-Za-z0-9_-]/g, "_");
  return cleaned.length > 0 ? cleaned : "unknown";
}

export function resolveSleepRoot(opts?: { stateDir?: string }): string {
  const base = opts?.stateDir ?? resolveStateDir();
  return path.join(base, "sleep");
}

export function resolveSleepPaths(
  agentId: string,
  sessionKey: string,
  opts?: { stateDir?: string },
): SleepPaths {
  const dir = path.join(resolveSleepRoot(opts), safeAgentId(agentId), hashSessionKey(sessionKey));
  return {
    dir,
    statePath: path.join(dir, "state.json"),
    handoffPath: path.join(dir, "handoff.md"),
  };
}

function claimLockPath(paths: SleepPaths, generation: number): string {
  return path.join(paths.dir, `claim-${generation}.lock`);
}

export function readSleepState(paths: SleepPaths): SleepState | null {
  let raw: string;
  try {
    raw = fs.readFileSync(paths.statePath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
  const parsed = JSON.parse(raw) as Partial<SleepState>;
  if (
    !parsed ||
    (parsed.phase !== "armed" && parsed.phase !== "claimed" && parsed.phase !== "consumed") ||
    typeof parsed.generation !== "number"
  ) {
    return null;
  }
  return {
    phase: parsed.phase,
    generation: parsed.generation,
    armedAt: parsed.armedAt ?? 0,
    handoffBytes: parsed.handoffBytes ?? 0,
    noticeSent: parsed.noticeSent ?? false,
    freshSessionId: parsed.freshSessionId,
    claimedAt: parsed.claimedAt,
    consumedAt: parsed.consumedAt,
  };
}

function writeStateAtomic(paths: SleepPaths, state: SleepState): void {
  const tmp = `${paths.statePath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 1), { mode: FILE_MODE });
  fs.renameSync(tmp, paths.statePath);
}

export function readHandoff(paths: SleepPaths): string | null {
  try {
    return fs.readFileSync(paths.handoffPath, "utf-8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

/**
 * Arm sleep for a session: persist the handoff and move to ARMED on a new
 * generation. Rejects an oversized handoff before writing anything.
 */
export function armSleep(
  paths: SleepPaths,
  handoff: string,
  opts?: { maxBytes?: number; now?: number },
): SleepState {
  const maxBytes = opts?.maxBytes ?? DEFAULT_HANDOFF_MAX_BYTES;
  const bytes = Buffer.byteLength(handoff, "utf-8");
  if (bytes > maxBytes) {
    throw new SleepHandoffTooLargeError(bytes, maxBytes);
  }
  fs.mkdirSync(paths.dir, { recursive: true, mode: DIR_MODE });
  // Best-effort: ensure the directory is private even if it pre-existed.
  try {
    fs.chmodSync(paths.dir, DIR_MODE);
  } catch {
    /* non-POSIX or not owner; ignore */
  }
  const prev = readSleepState(paths);
  const generation = (prev?.generation ?? 0) + 1;
  // Clear any stale claim tokens from earlier generations.
  for (const name of safeReaddir(paths.dir)) {
    if (name.startsWith("claim-")) {
      try {
        fs.rmSync(path.join(paths.dir, name), { force: true });
      } catch {
        /* ignore */
      }
    }
  }
  const handoffTmp = `${paths.handoffPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(handoffTmp, handoff, { mode: FILE_MODE });
  fs.renameSync(handoffTmp, paths.handoffPath);
  const state: SleepState = {
    phase: "armed",
    generation,
    armedAt: opts?.now ?? Date.now(),
    handoffBytes: bytes,
    noticeSent: false,
  };
  writeStateAtomic(paths, state);
  return state;
}

/**
 * Compare-and-claim: exactly one caller may transition ARMED → CLAIMED for a
 * given generation. Uses O_CREAT|O_EXCL on a generation-scoped lock, so even two
 * callers that both observed ARMED cannot both win. Returns the minted fresh
 * session id and generation to the winner, or null to a loser / when not armed.
 */
export function claimWake(
  paths: SleepPaths,
  mintSessionId: () => string,
  opts?: { now?: number },
): { freshSessionId: string; generation: number } | null {
  const state = readSleepState(paths);
  if (!state || state.phase !== "armed") {
    return null;
  }
  const lockPath = claimLockPath(paths, state.generation);
  let fd: number;
  try {
    fd = fs.openSync(lockPath, "wx", FILE_MODE); // O_CREAT|O_EXCL|O_WRONLY
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return null; // lost the race for this generation
    }
    throw err;
  }
  try {
    // Re-read under the exclusive lock; only the still-armed generation claims.
    const current = readSleepState(paths);
    if (!current || current.phase !== "armed" || current.generation !== state.generation) {
      return null;
    }
    const freshSessionId = mintSessionId();
    writeStateAtomic(paths, {
      ...current,
      phase: "claimed",
      freshSessionId,
      claimedAt: opts?.now ?? Date.now(),
    });
    return { freshSessionId, generation: current.generation };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * One-shot latch for the first grace-window courtesy notice. Returns true only
 * for the call that flips it (so exactly one notice is sent per sleep).
 */
export function markNoticeSent(paths: SleepPaths): boolean {
  const state = readSleepState(paths);
  if (!state || state.noticeSent) {
    return false;
  }
  writeStateAtomic(paths, { ...state, noticeSent: true });
  return true;
}

/**
 * Finalize consumption: CLAIMED(generation) → CONSUMED, then delete the handoff.
 * The caller must only invoke this after the fresh run AND its transcript
 * persistence have succeeded. Idempotent, and a no-op for a mismatched
 * generation (so a stale retry can never delete a newer sleep's handoff).
 */
export function markConsumed(paths: SleepPaths, generation: number): boolean {
  const state = readSleepState(paths);
  if (!state) {
    return false;
  }
  if (state.phase === "consumed" && state.generation === generation) {
    return true; // already done
  }
  if (state.phase !== "claimed" || state.generation !== generation) {
    return false;
  }
  writeStateAtomic(paths, { ...state, phase: "consumed", consumedAt: Date.now() });
  try {
    fs.rmSync(paths.handoffPath, { force: true });
  } catch {
    /* best effort; the consumed tombstone is authoritative */
  }
  return true;
}

/** Remove all sleep state for a session (e.g. on disable or janitor cleanup). */
export function clearSleep(paths: SleepPaths): void {
  try {
    fs.rmSync(paths.dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}
