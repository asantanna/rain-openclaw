import { Type } from "@sinclair/typebox";
import type { OpenClawConfig } from "../../config/config.js";
import { resolveSleepConfig } from "../../auto-reply/sleep/sleep-config.js";
import { isSleepableSessionKey } from "../../auto-reply/sleep/sleep-session.js";
import {
  armSleep,
  resolveSleepPaths,
  SleepHandoffTooLargeError,
} from "../../auto-reply/sleep/sleep-state.js";
import { resolveSessionAgentId } from "../agent-scope.js";
import { type AnyAgentTool, jsonResult } from "./common.js";

/** Fixed confirmation emitted by the tool itself (not a second model turn). */
export const SLEEP_GOODNIGHT = "Goodnight — going to sleep now. Wake me with a message. 🌙";

const SleepToolSchema = Type.Object({
  handoff: Type.String({
    description:
      "Your HOT handoff for waking fresh — ONLY what tomorrow-you needs that isn't already in your identity/MEMORY/checkpoint. Suggested sections: settled · uncertain · files-that-matter · constraints+stops · first-next-step · open commitments (who's waiting for what) · what-to-leave-behind (the debris to drop). Keep it tight; it is size-capped.",
  }),
});

/**
 * The self-authored sleep tool. Arms a clean-context boundary for the CURRENT
 * live session: writes the handoff, moves sleep to ARMED, and returns a fixed
 * goodnight. The next qualifying message wakes the agent in a fresh session with
 * the handoff injected (see the wake + bootstrap wiring).
 *
 * Only added to the tool list when sleep is enabled for the agent, so when
 * disabled it does not exist. It additionally refuses to arm from a non-live
 * (cron/hook/probe) session, returning a clear error and writing no state.
 */
export function createSleepTool(opts: {
  agentSessionKey?: string;
  config?: OpenClawConfig;
}): AnyAgentTool {
  return {
    label: "Sleep",
    name: "sleep",
    description:
      "End this conversation cleanly and go to sleep: you author a short handoff of what's HOT, the context resets, and the next message wakes you fresh with that handoff — continuity without accumulation. Call this only when you've decided to rest. After it succeeds your turn is over: do not call more tools or write more — the goodnight is sent for you.",
    parameters: SleepToolSchema,
    execute: async (_toolCallId, args) => {
      const sessionKey = opts.agentSessionKey?.trim();
      const agentId = resolveSessionAgentId({ sessionKey, config: opts.config });
      const sleepCfg = resolveSleepConfig(opts.config, agentId);
      if (!sleepCfg.enabled) {
        return jsonResult({ ok: false, error: "The sleep tool is not enabled for this agent." });
      }
      if (!isSleepableSessionKey(sessionKey)) {
        return jsonResult({
          ok: false,
          error:
            "Sleep is only available in a live conversation, not a scheduled or background session.",
        });
      }
      const handoff =
        typeof (args as { handoff?: unknown }).handoff === "string"
          ? (args as { handoff: string }).handoff
          : "";
      const paths = resolveSleepPaths(agentId, sessionKey as string);
      try {
        armSleep(paths, handoff, { maxBytes: sleepCfg.handoffMaxBytes });
      } catch (err) {
        if (err instanceof SleepHandoffTooLargeError) {
          return jsonResult({
            ok: false,
            error: `Handoff is too large (${err.bytes} bytes; cap ${err.maxBytes}). Keep only what's HOT and try again.`,
          });
        }
        throw err;
      }
      return jsonResult({
        ok: true,
        asleep: true,
        terminal: true,
        message: SLEEP_GOODNIGHT,
      });
    },
  };
}
