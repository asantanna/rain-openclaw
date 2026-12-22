import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/config.js";
import { DEFAULT_SLEEP_GRACE_MINUTES, resolveSleepConfig } from "./sleep-config.js";
import { DEFAULT_HANDOFF_MAX_BYTES } from "./sleep-state.js";

function cfg(partial: unknown): OpenClawConfig {
  return partial as OpenClawConfig;
}

describe("resolveSleepConfig", () => {
  it("defaults to disabled with sane fallbacks when nothing is configured", () => {
    const r = resolveSleepConfig(cfg({}), "rain");
    expect(r.enabled).toBe(false);
    expect(r.graceMs).toBe(DEFAULT_SLEEP_GRACE_MINUTES * 60_000);
    expect(r.handoffMaxBytes).toBe(DEFAULT_HANDOFF_MAX_BYTES);
    expect(r.teammateAllowlist).toEqual([]);
  });

  it("is disabled for an agent with no entry even if another agent is enabled", () => {
    const c = cfg({
      agents: { list: [{ id: "rain", sleep: { enabled: true } }, { id: "tio-claude" }] },
    });
    expect(resolveSleepConfig(c, "rain").enabled).toBe(true);
    expect(resolveSleepConfig(c, "tio-claude").enabled).toBe(false);
    expect(resolveSleepConfig(c, "cairn").enabled).toBe(false); // not in list at all
  });

  it("per-agent entry overrides defaults field by field", () => {
    const c = cfg({
      agents: {
        defaults: { sleep: { enabled: true, graceMinutes: 30, teammateAllowlist: ["tio"] } },
        list: [{ id: "rain", sleep: { enabled: false } }],
      },
    });
    const rain = resolveSleepConfig(c, "rain");
    expect(rain.enabled).toBe(false); // entry wins
    expect(rain.graceMs).toBe(30 * 60_000); // inherited from defaults
    expect(rain.teammateAllowlist).toEqual(["tio"]);
  });

  it("converts grace minutes to ms and clamps negatives to zero", () => {
    expect(
      resolveSleepConfig(cfg({ agents: { defaults: { sleep: { graceMinutes: 0 } } } }), "x")
        .graceMs,
    ).toBe(0);
    expect(
      resolveSleepConfig(cfg({ agents: { defaults: { sleep: { graceMinutes: -5 } } } }), "x")
        .graceMs,
    ).toBe(0);
    expect(
      resolveSleepConfig(cfg({ agents: { defaults: { sleep: { graceMinutes: 2.5 } } } }), "x")
        .graceMs,
    ).toBe(150_000);
  });

  it("normalizes the agent id when matching list entries", () => {
    const c = cfg({ agents: { list: [{ id: "Tio-Claude", sleep: { enabled: true } }] } });
    expect(resolveSleepConfig(c, "tio-claude").enabled).toBe(true);
  });

  it("returns a copy of the allowlist (callers cannot mutate config)", () => {
    const list = ["tio", "cairn"];
    const c = cfg({ agents: { defaults: { sleep: { teammateAllowlist: list } } } });
    const r = resolveSleepConfig(c, "rain");
    r.teammateAllowlist.push("evil");
    expect(list).toEqual(["tio", "cairn"]);
  });
});
