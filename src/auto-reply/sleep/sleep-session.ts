import { classifySessionKeyShape } from "../../routing/session-key.js";

/**
 * Markers of a scheduled / ephemeral / background session that must NOT be
 * sleepable: cron jobs (`agent:x:cron:<job>`, `...:cron:<job>:run:<uuid>`),
 * hook-driven runs (`agent:x:hook:...`), and probe sessions. Sleep is only for a
 * live conversational session (group / direct / main).
 */
const NON_LIVE_MARKERS = [":cron:", ":hook:", ":run:", ":probe:"] as const;

/**
 * True only for a live conversational session key an agent actually lives in.
 * The sleep tool errors (no-op) everywhere else, so a cron/hook/probe run can
 * never arm sleep. Conservative by design: anything it can't confidently call
 * "live" is rejected.
 */
export function isSleepableSessionKey(sessionKey: string | undefined | null): boolean {
  const raw = (sessionKey ?? "").trim();
  if (!raw) {
    return false;
  }
  if (classifySessionKeyShape(raw) !== "agent") {
    return false;
  }
  const lower = raw.toLowerCase();
  if (lower.startsWith("probe-") || lower.includes("probe")) {
    return false;
  }
  return !NON_LIVE_MARKERS.some((marker) => lower.includes(marker));
}
