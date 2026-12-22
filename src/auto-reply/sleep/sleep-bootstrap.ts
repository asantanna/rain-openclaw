import fs from "node:fs";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveSessionTranscriptPath } from "../../config/sessions.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { resolveSleepConfig } from "./sleep-config.js";
import { isSleepableSessionKey } from "./sleep-session.js";
import { markConsumed, readSleepState, resolveSleepPaths } from "./sleep-state.js";
import { wakeSentinel } from "./sleep-wake.js";

/**
 * Sleep runtime glue (no bootstrap hook — the handoff is delivered by prepending
 * it to the first woken user turn in `initSessionState`, so it persists in the
 * transcript instead of living only in one run's ephemeral system prompt).
 */

function transcriptHasSentinel(transcriptPath: string | undefined, sentinel: string): boolean {
  if (!transcriptPath) {
    return false;
  }
  try {
    return fs.readFileSync(transcriptPath, "utf-8").includes(sentinel);
  } catch {
    return false; // fail-safe: unreadable transcript => not proven => do not consume
  }
}

/**
 * Finalize sleep after a run whose transcript has been persisted. Consume
 * (CLAIMED -> CONSUMED, deleting the handoff) ONLY once the handoff is PROVEN
 * durably present in the woken session's transcript — the generation-bound
 * wakeup sentinel is physically in the persisted `.jsonl`. This is the safety
 * interlock: if the handoff never reached the transcript, it is NOT deleted, so
 * it survives for a later turn. Idempotent; no-op when sleep is disabled or this
 * session is not the claimed wake.
 */
export function finalizeSleepAfterRun(params: {
  cfg?: OpenClawConfig;
  sessionKey?: string;
  sessionId?: string;
  transcriptPath?: string;
}): void {
  const { cfg, sessionKey, sessionId, transcriptPath } = params;
  if (!sessionKey || !sessionId) {
    return;
  }
  const agentId = resolveAgentIdFromSessionKey(sessionKey);
  if (!resolveSleepConfig(cfg, agentId).enabled) {
    return;
  }
  const paths = resolveSleepPaths(agentId, sessionKey);
  const state = readSleepState(paths);
  if (state?.phase !== "claimed" || state.freshSessionId !== sessionId) {
    return;
  }
  const path = transcriptPath ?? resolveSessionTranscriptPath(sessionId, agentId);
  if (!transcriptHasSentinel(path, wakeSentinel(state.generation))) {
    return; // interlock: handoff not proven in the transcript -> keep it
  }
  markConsumed(paths, state.generation);
}

/**
 * True when a scheduled beat (heartbeat / cron targeting the live session) must
 * be skipped because the session is ARMED asleep. No-op (false) unless sleep is
 * enabled for the agent and the live session is currently armed. A beat that
 * comes due during sleep is SKIPPED, never deferred.
 */
export function isSessionAsleep(
  cfg: OpenClawConfig | undefined,
  sessionKey: string | undefined,
): boolean {
  if (!sessionKey || !isSleepableSessionKey(sessionKey)) {
    return false;
  }
  const agentId = resolveAgentIdFromSessionKey(sessionKey);
  if (!resolveSleepConfig(cfg, agentId).enabled) {
    return false;
  }
  return readSleepState(resolveSleepPaths(agentId, sessionKey))?.phase === "armed";
}

/**
 * Deterministic system confirmation to post when an agent arms sleep THIS turn,
 * so the group reliably learns the agent is down (independent of whether the
 * model remembered to say goodnight). Returns the line to deliver, or undefined
 * if the session was not just armed. `armedSinceMs` is the turn's start time, so
 * only a sleep armed during this turn triggers the confirmation.
 */
export function sleepArmConfirmation(params: {
  cfg?: OpenClawConfig;
  sessionKey?: string;
  armedSinceMs: number;
}): string | undefined {
  const { cfg, sessionKey, armedSinceMs } = params;
  if (!sessionKey || !isSleepableSessionKey(sessionKey)) {
    return undefined;
  }
  const agentId = resolveAgentIdFromSessionKey(sessionKey);
  if (!resolveSleepConfig(cfg, agentId).enabled) {
    return undefined;
  }
  const state = readSleepState(resolveSleepPaths(agentId, sessionKey));
  if (state?.phase === "armed" && state.armedAt >= armedSinceMs) {
    // Name the sleeper so the confirmation is distinct per agent. A fixed
    // string collides in the 60s Telegram outbound-dedup window when two
    // agents sleep back-to-back in the same group — the second one's line
    // gets suppressed as a duplicate (observed 2026-12-21: Rain's eaten
    // 22s after Tio's). Including agentId keeps each hash unique.
    return `🌙 ${agentId} is now asleep — send me a message and I'll wake up.`;
  }
  return undefined;
}
