/**
 * Pure wake-decision logic for a sleeping session (no fs / no runtime), so it is
 * unit-testable in isolation. The session layer does the IO (claim, notice
 * latch) based on what these return.
 *
 * Sender class comes from the TRUSTED routing identity, never display labels:
 *  - person   → an authenticated owner (human) — wakes immediately
 *  - teammate → an authenticated sender id on the configured allowlist — wakes
 *               only after the grace window; within grace it is dropped (with a
 *               one-shot courtesy notice)
 *  - other    → anything else (unknown/external automated, non-owner, unmatched)
 *               — dropped silently, no notice (never leak sleep status)
 */
export type WakeSenderClass = "person" | "teammate" | "other";

export type WakeAction = "wake" | "drop-teammate-grace" | "drop-silent";

export function classifyWakeSender(params: {
  senderIsOwner: boolean;
  senderId?: string;
  /** Trusted source-agent id for an A2A group relay (no SenderId on those). */
  relaySourceAgentId?: string;
  teammateAllowlist: string[];
}): WakeSenderClass {
  if (params.senderIsOwner) {
    return "person";
  }
  const allow = new Set(params.teammateAllowlist.map((e) => e.trim().toLowerCase()));
  const candidates = [params.relaySourceAgentId, params.senderId]
    .map((c) => c?.trim().toLowerCase())
    .filter((c): c is string => Boolean(c));
  if (candidates.some((c) => allow.has(c))) {
    return "teammate";
  }
  return "other";
}

export function resolveWakeAction(params: {
  sender: WakeSenderClass;
  armedAt: number;
  now: number;
  graceMs: number;
}): WakeAction {
  if (params.sender === "person") {
    return "wake";
  }
  if (params.sender === "teammate") {
    return params.now - params.armedAt >= params.graceMs ? "wake" : "drop-teammate-grace";
  }
  return "drop-silent";
}

/**
 * Generation-bound sentinel embedded in the wakeup note. It lands in the fresh
 * session's first user turn (and thus the persisted transcript), so consumption
 * can PROVE the handoff is durably in the transcript — not merely that one model
 * call saw an ephemeral system-prompt file.
 */
export function wakeSentinel(generation: number): string {
  return `[[sleep-wakeup-note gen:${generation}]]`;
}

/**
 * The wakeup note prepended to the first woken user turn. Because it rides the
 * user turn, it persists in conversation history and survives even if the agent
 * replies NO_REPLY on the first turn — unlike an ephemeral system-prompt file.
 */
export function buildWakeInjection(handoff: string, generation: number): string {
  return (
    "You have just WOKEN UP. Before you went to sleep you left yourself the wakeup " +
    "note below — the HOT, in-progress context to resume with. Your durable identity, " +
    "memory, and files are already loaded; this note is the working state that isn't " +
    "saved in them. Read it, get your bearings, then respond to the message that woke you.\n\n" +
    `==== your wakeup note ${wakeSentinel(generation)} ====\n` +
    `${handoff.trim()}\n` +
    "==== end of wakeup note ====\n\n" +
    "--- the message that woke you ---\n"
  );
}

/** First-person courtesy bounce posted once per sleep when a teammate pings during grace. */
export function buildSleepNotice(graceMinutes: number): string {
  const mins = Math.max(0, Math.round(graceMinutes));
  return (
    `💤 I'm asleep right now, so that didn't reach me. ` +
    `A teammate can wake me about ${mins} minute${mins === 1 ? "" : "s"} after I go to sleep; ` +
    `a person can wake me anytime.`
  );
}
