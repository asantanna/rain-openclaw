import type { OpenClawConfig } from "../../config/config.js";
import type { InternalHookEvent } from "../../hooks/internal-hooks.js";
import { DEFAULT_SLEEP_HANDOFF_FILENAME } from "../../agents/workspace.js";
import { isAgentBootstrapEvent, registerInternalHook } from "../../hooks/internal-hooks.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { resolveSleepConfig } from "./sleep-config.js";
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

let registered = false;

/** Register the sleep bootstrap hook once per process (idempotent). */
export function registerSleepBootstrapHook(): void {
  if (registered) {
    return;
  }
  registerInternalHook("agent:bootstrap", sleepBootstrapHandler);
  registered = true;
}

/**
 * Finalize sleep after a run whose transcript has been persisted. Moves a
 * CLAIMED wake bound to this session to CONSUMED (deleting the handoff). Called
 * at the post-run persistence point, so the handoff is removed only after the
 * woken run is durably written — and never before. Idempotent and a no-op when
 * sleep is disabled or this session is not the claimed wake.
 */
export function finalizeSleepAfterRun(params: {
  cfg?: OpenClawConfig;
  sessionKey?: string;
  sessionId?: string;
}): void {
  const { cfg, sessionKey, sessionId } = params;
  if (!sessionKey || !sessionId) {
    return;
  }
  const agentId = resolveAgentIdFromSessionKey(sessionKey);
  if (!resolveSleepConfig(cfg, agentId).enabled) {
    return;
  }
  const paths = resolveSleepPaths(agentId, sessionKey);
  const state = readSleepState(paths);
  if (state?.phase === "claimed" && state.freshSessionId === sessionId) {
    markConsumed(paths, state.generation);
  }
}
