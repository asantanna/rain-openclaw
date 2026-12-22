import type { OpenClawConfig } from "../../config/config.js";
import type { InternalHookEvent } from "../../hooks/internal-hooks.js";
import { DEFAULT_SLEEP_HANDOFF_FILENAME } from "../../agents/workspace.js";
import {
  isAgentBootstrapEvent,
  registerInternalHook,
  unregisterInternalHook,
} from "../../hooks/internal-hooks.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { resolveSleepConfig } from "./sleep-config.js";
import { isSleepableSessionKey } from "./sleep-session.js";
import { markConsumed, readHandoff, readSleepState, resolveSleepPaths } from "./sleep-state.js";

const HANDOFF_HEADER =
  "# Handoff from your last session\n\n" +
  "_You wrote this just before you went to sleep — the HOT context to pick up with. " +
  "Your durable identity and memory are already loaded above; take this in, then carry " +
  "forward only what still matters._\n\n";

/**
 * agent:bootstrap handler. On the first turn of a freshly-woken session (sleep
 * CLAIMED and bound to this sessionId, handoff still present), append the
 * handoff as a one-shot bootstrap file. No-op unless sleep is enabled for the
 * agent and this exact session is the claimed wake, so it is inert when
 * disabled. Safe to run every bootstrap: once consumed, the state is no longer
 * "claimed" and nothing is injected.
 */
export function sleepBootstrapHandler(event: InternalHookEvent): void {
  if (!isAgentBootstrapEvent(event)) {
    return;
  }
  const ctx = event.context;
  const sessionKey = ctx.sessionKey;
  const sessionId = ctx.sessionId;
  if (!sessionKey || !sessionId) {
    return;
  }
  const agentId = ctx.agentId ?? resolveAgentIdFromSessionKey(sessionKey);
  if (!resolveSleepConfig(ctx.cfg, agentId).enabled) {
    return;
  }
  const paths = resolveSleepPaths(agentId, sessionKey);
  const state = readSleepState(paths);
  if (!state || state.phase !== "claimed" || state.freshSessionId !== sessionId) {
    return;
  }
  const handoff = readHandoff(paths);
  if (!handoff) {
    return;
  }
  ctx.bootstrapFiles.push({
    name: DEFAULT_SLEEP_HANDOFF_FILENAME,
    path: paths.handoffPath,
    content: `${HANDOFF_HEADER}${handoff}`,
    missing: false,
  });
}

/**
 * True when a scheduled beat (heartbeat / cron targeting the live session) must
 * be skipped because the session is ARMED asleep. No-op (false) unless sleep is
 * enabled for the agent and the live session is currently armed. A beat that
 * comes due during sleep is SKIPPED, never deferred — never queued to fire on
 * wake, which would re-poison the freshly-cleaned context.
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
 * Register the sleep bootstrap hook. Idempotent AND clear-safe: it unregisters
 * first, so exactly one registration survives, and a caller can safely re-run it
 * after `clearInternalHooks()` (which the gateway startup hook-loader calls).
 * Must be invoked AFTER that clear, or the handler is wiped and handoffs are
 * never injected.
 */
export function registerSleepBootstrapHook(): void {
  unregisterInternalHook("agent:bootstrap", sleepBootstrapHandler);
  registerInternalHook("agent:bootstrap", sleepBootstrapHandler);
}

/**
 * Finalize sleep after a run whose transcript has been persisted. Moves a
 * CLAIMED wake bound to this session to CONSUMED (deleting the handoff) — but
 * ONLY when `injectedHandoff` proves the handoff was actually appended to this
 * run's system prompt. This is the safety interlock: if injection did not
 * happen (e.g. the bootstrap hook was missing), the handoff is NOT deleted, so
 * it survives and can re-inject on a later turn. Called at the post-run
 * persistence point, so a consume means injected AND durably written. Idempotent
 * and a no-op when sleep is disabled or this session is not the claimed wake.
 *
 * `injectedHandoff` must come from the run's persisted system-prompt report
 * (SLEEP_HANDOFF.md present with injectedChars > 0), never assumed true.
 */
export function finalizeSleepAfterRun(params: {
  cfg?: OpenClawConfig;
  sessionKey?: string;
  sessionId?: string;
  injectedHandoff: boolean;
}): void {
  const { cfg, sessionKey, sessionId, injectedHandoff } = params;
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
  if (!injectedHandoff) {
    // Interlock: refuse to consume (and thus delete) a handoff that was never
    // injected into the model's context. Leave it CLAIMED so a later turn can
    // still deliver it once the injection path is healthy.
    return;
  }
  markConsumed(paths, state.generation);
}
