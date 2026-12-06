import { describe, expect, it } from "vitest";
import {
  formatCronMinuteKey,
  matchesCronExpression,
  parseCronExpression,
  validateCronTimezone,
} from "./cron.js";

describe("automations 5-field cron parser & matcher", () => {
  it("matches wildcards, lists, ranges, steps, and Sunday as 0 or 7", () => {
    const sundayMorningUtc = new Date("2026-06-07T04:15:00.000Z"); // Sunday
    expect(matchesCronExpression("15 4 * * 0", sundayMorningUtc, "UTC")).toBe(true);
    expect(matchesCronExpression("15 4 * * 7", sundayMorningUtc, "UTC")).toBe(true);
    expect(matchesCronExpression("*/15 0-6 * 6 *", sundayMorningUtc, "UTC")).toBe(true);
    expect(matchesCronExpression("0,15,30,45 4 * * *", sundayMorningUtc, "UTC")).toBe(true);
    expect(matchesCronExpression("16 4 * * *", sundayMorningUtc, "UTC")).toBe(false);
    expect(matchesCronExpression("15 4 * * 1-5", sundayMorningUtc, "UTC")).toBe(false);
  });

  it("uses standard Vixie OR semantics when both day-of-month and day-of-week are restricted", () => {
    // 2026-06-07 is Sunday (dow=0), day=7
    const date = new Date("2026-06-07T09:00:00.000Z");
    expect(matchesCronExpression("0 9 7 * 1", date, "UTC")).toBe(true); // dom matches
    expect(matchesCronExpression("0 9 1 * 0", date, "UTC")).toBe(true); // dow matches
    expect(matchesCronExpression("0 9 1 * 1", date, "UTC")).toBe(false); // neither matches
  });

  it("evaluates IANA timezones accurately and produces unique minute keys", () => {
    // 2026-06-07T02:30:00Z is 04:30 in Europe/Prague (UTC+2 in summer)
    const utcInstant = new Date("2026-06-07T02:30:00.000Z");
    expect(matchesCronExpression("30 4 * * *", utcInstant, "Europe/Prague")).toBe(true);
    expect(matchesCronExpression("30 4 * * *", utcInstant, "UTC")).toBe(false);
    expect(formatCronMinuteKey(utcInstant, "Europe/Prague")).toBe("2026-06-07T04:30@Europe/Prague");
    expect(formatCronMinuteKey(utcInstant, "UTC")).toBe("2026-06-07T02:30@UTC");
  });

  it("rejects malformed cron expressions and invalid timezones", () => {
    expect(() => parseCronExpression("* * * *")).toThrow(/5 fields/i);
    expect(() => parseCronExpression("60 * * * *")).toThrow(/out-of-bounds/i);
    expect(() => parseCronExpression("*/0 * * * *")).toThrow(/invalid cron step/i);
    expect(() => parseCronExpression("5-2 * * * *")).toThrow(/out-of-bounds/i);
    expect(() => validateCronTimezone("Mars/Olympus_Mons")).toThrow(/invalid iana timezone/i);
    expect(() => validateCronTimezone("Europe/Prague")).not.toThrow();
  });
});
