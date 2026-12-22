import { describe, expect, it } from "vitest";
import { buildSleepNotice, classifyWakeSender, resolveWakeAction } from "./sleep-wake.js";

describe("classifyWakeSender", () => {
  it("treats an authenticated owner as a person", () => {
    expect(classifyWakeSender({ senderIsOwner: true, teammateAllowlist: [] })).toBe("person");
  });

  it("matches a non-owner sender against the teammate allowlist (case-insensitive)", () => {
    expect(
      classifyWakeSender({
        senderIsOwner: false,
        senderId: "Tio-Bot",
        teammateAllowlist: ["tio-bot"],
      }),
    ).toBe("teammate");
  });

  it("falls back to 'other' for an unmatched or missing sender id", () => {
    expect(
      classifyWakeSender({
        senderIsOwner: false,
        senderId: "stranger",
        teammateAllowlist: ["tio"],
      }),
    ).toBe("other");
    expect(classifyWakeSender({ senderIsOwner: false, teammateAllowlist: ["tio"] })).toBe("other");
  });
});

describe("resolveWakeAction", () => {
  const base = { armedAt: 1_000_000, graceMs: 10 * 60_000 };

  it("a person always wakes", () => {
    expect(resolveWakeAction({ ...base, sender: "person", now: base.armedAt + 1 })).toBe("wake");
  });

  it("a teammate wakes only after the grace window", () => {
    expect(resolveWakeAction({ ...base, sender: "teammate", now: base.armedAt + 5 * 60_000 })).toBe(
      "drop-teammate-grace",
    );
    expect(
      resolveWakeAction({ ...base, sender: "teammate", now: base.armedAt + 10 * 60_000 }),
    ).toBe("wake");
    expect(
      resolveWakeAction({ ...base, sender: "teammate", now: base.armedAt + 11 * 60_000 }),
    ).toBe("wake");
  });

  it("anything else drops silently", () => {
    expect(resolveWakeAction({ ...base, sender: "other", now: base.armedAt + 999 * 60_000 })).toBe(
      "drop-silent",
    );
  });

  it("grace of 0 means a teammate wakes immediately", () => {
    expect(resolveWakeAction({ armedAt: 1000, graceMs: 0, sender: "teammate", now: 1000 })).toBe(
      "wake",
    );
  });
});

describe("buildSleepNotice", () => {
  it("names the grace minutes and pluralizes", () => {
    expect(buildSleepNotice(10)).toContain("10 minutes");
    expect(buildSleepNotice(1)).toContain("1 minute");
    expect(buildSleepNotice(1)).not.toContain("1 minutes");
  });
});
