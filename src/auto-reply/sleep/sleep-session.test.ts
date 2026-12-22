import { describe, expect, it } from "vitest";
import { isSleepableSessionKey } from "./sleep-session.js";

describe("isSleepableSessionKey", () => {
  it("accepts live conversational sessions", () => {
    expect(isSleepableSessionKey("agent:rain:telegram:group:-5255152440")).toBe(true);
    expect(isSleepableSessionKey("agent:rain:main")).toBe(true);
    expect(isSleepableSessionKey("agent:tio-claude:whatsapp:direct:12025550000")).toBe(true);
  });

  it("rejects scheduled / ephemeral / background sessions", () => {
    expect(isSleepableSessionKey("agent:rain:cron:journal-daily-rain")).toBe(false);
    expect(isSleepableSessionKey("agent:rain:cron:job-1:run:abc-uuid")).toBe(false);
    expect(isSleepableSessionKey("agent:main:hook:gmail:msg-1")).toBe(false);
    expect(isSleepableSessionKey("probe-123")).toBe(false);
  });

  it("rejects empty / malformed / non-agent keys", () => {
    expect(isSleepableSessionKey("")).toBe(false);
    expect(isSleepableSessionKey(undefined)).toBe(false);
    expect(isSleepableSessionKey(null)).toBe(false);
    expect(isSleepableSessionKey("telegram:12345")).toBe(false); // legacy/alias, not agent-shaped
  });
});
