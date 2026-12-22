import type { OpenClawConfig } from "../../config/config.js";
import { normalizeAgentId } from "../../routing/session-key.js";
import { DEFAULT_HANDOFF_MAX_BYTES } from "./sleep-state.js";

/**
 * Resolved, defaults-applied sleep settings for one agent. `resolveSleepConfig`
 * is the single gate the rest of the feature consults: when `enabled` is false
 * (the default — absent config, or `enabled` falsy), every call site is a strict
 * no-op, so the feature has zero observable effect on a running agent.
 */
export interface ResolvedSleepConfig {
  enabled: boolean;
  /** Grace window before an AI teammate message may wake a sleeping agent. */
  graceMs: number;
  handoffMaxBytes: number;
  /** Authenticated sender ids / agent ids treated as internal AI teammates. */
  teammateAllowlist: string[];
}

export const DEFAULT_SLEEP_GRACE_MINUTES = 10;

type SleepBlock = NonNullable<
  NonNullable<NonNullable<OpenClawConfig["agents"]>["defaults"]>["sleep"]
>;

function agentSleepBlock(cfg: OpenClawConfig | undefined, agentId: string): SleepBlock | undefined {
  const list = cfg?.agents?.list;
  if (!Array.isArray(list)) {
    return undefined;
  }
  const target = normalizeAgentId(agentId);
  for (const entry of list) {
    if (entry && typeof entry === "object" && normalizeAgentId(entry.id) === target) {
      return entry.sleep;
    }
  }
  return undefined;
}

/**
 * Effective sleep config for an agent: the per-agent entry overrides
 * `agents.defaults`, field by field, then built-in defaults fill the rest.
 * grace/cap/allowlist are global in intent (set once in defaults) but a
 * per-agent override is honored if present.
 */
export function resolveSleepConfig(
  cfg: OpenClawConfig | undefined,
  agentId: string,
): ResolvedSleepConfig {
  const defaults = cfg?.agents?.defaults?.sleep;
  const entry = agentSleepBlock(cfg, agentId);
  const enabled = Boolean(entry?.enabled ?? defaults?.enabled ?? false);
  const graceMinutes = entry?.graceMinutes ?? defaults?.graceMinutes ?? DEFAULT_SLEEP_GRACE_MINUTES;
  const handoffMaxBytes =
    entry?.handoffMaxBytes ?? defaults?.handoffMaxBytes ?? DEFAULT_HANDOFF_MAX_BYTES;
  const teammateAllowlist = entry?.teammateAllowlist ?? defaults?.teammateAllowlist ?? [];
  return {
    enabled,
    graceMs: Math.max(0, graceMinutes) * 60_000,
    handoffMaxBytes,
    teammateAllowlist: [...teammateAllowlist],
  };
}
