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
  teammateAllowlist: string[];
}): WakeSenderClass {
  if (params.senderIsOwner) {
    return "person";
  }
  const sid = params.senderId?.trim().toLowerCase();
  if (sid) {
    for (const entry of params.teammateAllowlist) {
      if (entry.trim().toLowerCase() === sid) {
        return "teammate";
      }
    }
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

/** First-person courtesy bounce posted once per sleep when a teammate pings during grace. */
export function buildSleepNotice(graceMinutes: number): string {
  const mins = Math.max(0, Math.round(graceMinutes));
  return (
    `💤 I'm asleep right now, so that didn't reach me. ` +
    `A teammate can wake me about ${mins} minute${mins === 1 ? "" : "s"} after I go to sleep; ` +
    `a person can wake me anytime.`
  );
}
