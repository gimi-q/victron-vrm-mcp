import { fc, test as propTest } from "@fast-check/vitest";
import { describe, expect, it } from "vitest";
import {
  DAY_MS,
  HOUR_MS,
  PRESETS,
  addDays,
  detectEpochUnit,
  epochMsOrNull,
  formatLocalIso,
  isPlausibleEpochMs,
  MAX_CACHED_ZONES,
  canonicalTimeZone,
  isValidTimeZone,
  localDate,
  localIsoOrNull,
  offsetMinutes,
  resolvePreset,
  startOfLocalDay,
  toEpochMs,
  toEpochSeconds,
  zoneCacheKeys,
  zoneOrUtc
} from "./time.js";

const ZONES = [
  "Australia/Lord_Howe",
  "Pacific/Chatham",
  "America/Santiago",
  "Europe/Paris",
  "America/Havana",
  "Asia/Kolkata",
  "America/St_Johns",
  "UTC"
] as const;

const zone = fc.constantFrom(...ZONES);
/** Instants 2020-2035, which covers many DST transitions in every zone above. */
const instant = fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2035, 0, 1) });
const sameDate = (a: { year: number; month: number; day: number }, b: typeof a) =>
  a.year === b.year && a.month === b.month && a.day === b.day;
const cmpDate = (a: { year: number; month: number; day: number }, b: typeof a) =>
  a.year - b.year || a.month - b.month || a.day - b.day;

describe("offsetMinutes", () => {
  it.each([
    ["Europe/Paris", Date.UTC(2026, 0, 15), 60],
    ["Europe/Paris", Date.UTC(2026, 6, 15), 120],
    ["Australia/Lord_Howe", Date.UTC(2026, 6, 15), 630],
    ["Australia/Lord_Howe", Date.UTC(2026, 0, 15), 660],
    ["Pacific/Chatham", Date.UTC(2026, 6, 15), 765],
    ["Pacific/Chatham", Date.UTC(2026, 0, 15), 825],
    ["America/Santiago", Date.UTC(2026, 6, 15), -240],
    ["America/Santiago", Date.UTC(2026, 0, 15), -180],
    ["America/St_Johns", Date.UTC(2026, 0, 15), -210],
    ["UTC", Date.UTC(2026, 0, 15), 0]
  ])("%s at %d is %d minutes", (tz, at, expected) => {
    expect(offsetMinutes(at, tz)).toBe(expected);
  });

  it("ignores sub-second precision", () => {
    expect(offsetMinutes(Date.UTC(2026, 0, 15) + 999, "Europe/Paris")).toBe(60);
  });
});

describe("startOfLocalDay on transition days", () => {
  const hours = (tz: string, y: number, m: number, d: number) => {
    const date = { year: y, month: m, day: d };
    return (startOfLocalDay(addDays(date, 1), tz) - startOfLocalDay(date, tz)) / HOUR_MS;
  };

  it.each([
    ["Europe/Paris", 2026, 3, 29, 23, "2026-03-29T00:00:00+01:00"],
    ["Europe/Paris", 2026, 10, 25, 25, "2026-10-25T00:00:00+02:00"],
    ["Australia/Lord_Howe", 2026, 10, 4, 23.5, "2026-10-04T00:00:00+10:30"],
    ["Australia/Lord_Howe", 2026, 4, 5, 24.5, "2026-04-05T00:00:00+11:00"],
    ["Pacific/Chatham", 2026, 9, 27, 23, "2026-09-27T00:00:00+12:45"],
    ["Pacific/Chatham", 2026, 4, 5, 25, "2026-04-05T00:00:00+13:45"],
    // Santiago springs forward at midnight: 00:00 does not exist, the day starts at 01:00.
    ["America/Santiago", 2026, 9, 6, 23, "2026-09-06T01:00:00-03:00"],
    // Santiago falls back at midnight into the previous day: Saturday gets 25 hours.
    ["America/Santiago", 2026, 4, 4, 25, "2026-04-04T00:00:00-03:00"],
    // Havana falls back from 01:00 to 00:00: midnight happens twice, the earliest one wins.
    ["America/Havana", 2026, 11, 1, 25, "2026-11-01T00:00:00-04:00"]
  ])("%s %d-%d-%d lasts %d h and starts at %s", (tz, y, m, d, expectedHours, expectedStart) => {
    expect(hours(tz, y, m, d)).toBe(expectedHours);
    expect(formatLocalIso(startOfLocalDay({ year: y, month: m, day: d }, tz), tz)).toBe(expectedStart);
  });

  it("gives a skipped calendar day zero length (Samoa, 2011-12-30)", () => {
    expect(hours("Pacific/Apia", 2011, 12, 30)).toBe(0);
  });
});

describe("startOfLocalDay properties", () => {
  propTest.prop([instant, zone], { numRuns: 300 })("is the first instant of its local date", (at, tz) => {
    const date = localDate(at, tz);
    const start = startOfLocalDay(date, tz);
    expect(sameDate(localDate(start, tz), date)).toBe(true);
    expect(start).toBeLessThanOrEqual(at);
    // One second earlier belongs to an earlier date.
    expect(cmpDate(localDate(start - 1000, tz), date)).toBeLessThan(0);
  });

  propTest.prop([instant, zone], { numRuns: 300 })("days last between 22 and 26 hours", (at, tz) => {
    const date = localDate(at, tz);
    const length = startOfLocalDay(addDays(date, 1), tz) - startOfLocalDay(date, tz);
    expect(length).toBeGreaterThanOrEqual(22 * HOUR_MS);
    expect(length).toBeLessThanOrEqual(26 * HOUR_MS);
  });
});

describe("resolvePreset", () => {
  const now = Date.UTC(2026, 2, 29, 12, 0, 0); // Paris DST day, 14:00 local

  it("today runs from local midnight to now", () => {
    const range = resolvePreset("today", "Europe/Paris", now);
    expect(range).toEqual({
      preset: "today",
      timeZone: "Europe/Paris",
      startMs: Date.UTC(2026, 2, 28, 23),
      endMs: now
    });
  });

  it("yesterday is the full previous local day", () => {
    const range = resolvePreset("yesterday", "Europe/Paris", now);
    expect(range.startMs).toBe(Date.UTC(2026, 2, 27, 23));
    expect(range.endMs).toBe(Date.UTC(2026, 2, 28, 23));
  });

  it("last7d covers 7 local dates including today", () => {
    const range = resolvePreset("last7d", "Europe/Paris", now);
    expect(formatLocalIso(range.startMs, "Europe/Paris")).toBe("2026-03-23T00:00:00+01:00");
    expect(range.endMs).toBe(now);
  });

  it("thisMonth starts on the 1st", () => {
    expect(formatLocalIso(resolvePreset("thisMonth", "Europe/Paris", now).startMs, "Europe/Paris")).toBe(
      "2026-03-01T00:00:00+01:00"
    );
  });

  it("lastMonth is the full previous month and wraps the year", () => {
    const march = resolvePreset("lastMonth", "Europe/Paris", now);
    expect(formatLocalIso(march.startMs, "Europe/Paris")).toBe("2026-02-01T00:00:00+01:00");
    expect(formatLocalIso(march.endMs, "Europe/Paris")).toBe("2026-03-01T00:00:00+01:00");
    const january = resolvePreset("lastMonth", "Pacific/Chatham", Date.UTC(2026, 0, 10));
    expect(formatLocalIso(january.startMs, "Pacific/Chatham")).toBe("2025-12-01T00:00:00+13:45");
  });

  it("uses the site's date, not the UTC date", () => {
    // 2026-01-01T11:00Z is already 2026-01-02 in Chatham (+13:45) and still 2026-01-01 in Santiago.
    const at = Date.UTC(2026, 0, 1, 11);
    expect(formatLocalIso(resolvePreset("today", "Pacific/Chatham", at).startMs, "Pacific/Chatham")).toBe(
      "2026-01-02T00:00:00+13:45"
    );
    expect(formatLocalIso(resolvePreset("today", "America/Santiago", at).startMs, "America/Santiago")).toBe(
      "2026-01-01T00:00:00-03:00"
    );
  });

  propTest.prop([instant, zone, fc.constantFrom(...PRESETS)], { numRuns: 400 })(
    "every preset is a non-empty range ending at or before now",
    (at, tz, preset) => {
      const range = resolvePreset(preset, tz, at);
      expect(range.startMs).toBeLessThanOrEqual(range.endMs);
      expect(range.endMs).toBeLessThanOrEqual(at);
      expect(range.startMs).toBeGreaterThan(at - 63 * DAY_MS);
      const startTime = formatLocalIso(range.startMs, tz).slice(11, 19);
      // Starts at local midnight, or at the end of a midnight DST gap.
      expect(["00:00:00", "01:00:00", "00:30:00"]).toContain(startTime);
    }
  );

  propTest.prop([instant, zone], { numRuns: 200 })("yesterday ends where today starts", (at, tz) => {
    expect(resolvePreset("yesterday", tz, at).endMs).toBe(resolvePreset("today", tz, at).startMs);
    expect(resolvePreset("lastMonth", tz, at).endMs).toBe(resolvePreset("thisMonth", tz, at).startMs);
  });
});

describe("formatLocalIso", () => {
  it.each([
    [Date.UTC(2026, 6, 1, 10, 5, 7), "Europe/Paris", "2026-07-01T12:05:07+02:00"],
    [Date.UTC(2026, 6, 1, 10), "Pacific/Chatham", "2026-07-01T22:45:00+12:45"],
    [Date.UTC(2026, 0, 1, 10), "America/St_Johns", "2026-01-01T06:30:00-03:30"],
    [Date.UTC(2026, 0, 1, 10), "UTC", "2026-01-01T10:00:00+00:00"]
  ])("formats %d in %s", (at, tz, expected) => {
    expect(formatLocalIso(at, tz)).toBe(expected);
  });

  propTest.prop([instant, zone], { numRuns: 300 })("parses back to the same second in every zone", (at, tz) => {
    expect(Date.parse(formatLocalIso(at, tz))).toBe(Math.floor(at / 1000) * 1000);
  });

  propTest.prop([instant, instant, zone], { numRuns: 300 })(
    "orders like the instants only when parsed, so results never sort by text",
    (a, b, tz) => {
      const [x, y] = [formatLocalIso(a, tz), formatLocalIso(b, tz)];
      expect(Math.sign(Date.parse(x) - Date.parse(y))).toBe(Math.sign(Math.floor(a / 1000) - Math.floor(b / 1000)));
    }
  );
});

describe("epochMsOrNull, localIsoOrNull and zoneOrUtc", () => {
  it.each([
    [1796664352, Date.UTC(2026, 11, 7, 17, 25, 52)],
    ["1796664352", Date.UTC(2026, 11, 7, 17, 25, 52)],
    [1796664352000, Date.UTC(2026, 11, 7, 17, 25, 52)],
    [946684800, Date.UTC(2000, 0, 1)],
    [1796664352.5, Date.UTC(2026, 11, 7, 17, 25, 52, 500)]
  ])("epochMsOrNull(%j) is %d", (value, expected) => {
    expect(epochMsOrNull(value)).toBe(expected);
  });

  it.each([
    [false],
    [true],
    [null],
    [undefined],
    [""],
    ["12a"],
    ["-5"],
    [0],
    [946684799],
    [Number.NaN],
    [Infinity],
    [4102444800],
    [" 1796664352"],
    ["1796664352.5"],
    ["1796664352 "]
  ])("epochMsOrNull(%j) is null", (value) => {
    expect(epochMsOrNull(value)).toBeNull();
  });

  it("localIsoOrNull reads seconds, digit strings and milliseconds, in the given zone", () => {
    const expected = "2026-12-07T13:00:00+01:00";
    expect(localIsoOrNull(1_796_644_800, "Europe/Paris")).toBe(expected);
    expect(localIsoOrNull("1796644800", "Europe/Paris")).toBe(expected);
    expect(localIsoOrNull(1_796_644_800_000, "Europe/Paris")).toBe(expected);
    expect(localIsoOrNull(1_796_644_800, "UTC")).toBe("2026-12-07T12:00:00+00:00");
    for (const value of [null, undefined, false, 0, 12, -5, 4_200_000_000])
      expect(localIsoOrNull(value, "UTC")).toBeNull();
  });

  it("zoneOrUtc keeps a known IANA zone and falls back to UTC", () => {
    expect(zoneOrUtc("Europe/Amsterdam")).toBe("Europe/Amsterdam");
    for (const value of ["Not/AZone", "", null, undefined]) expect(zoneOrUtc(value)).toBe("UTC");
  });

  propTest.prop([fc.integer({ min: 946_684_800, max: 4_102_444_799 })])(
    "seconds and their digit string agree, and round-trip through the local ISO string",
    (seconds) => {
      expect(epochMsOrNull(String(seconds))).toBe(seconds * 1000);
      expect(Date.parse(localIsoOrNull(seconds, "Asia/Kathmandu") as string)).toBe(seconds * 1000);
    }
  );
});

describe("isValidTimeZone", () => {
  it("accepts IANA names and rejects junk", () => {
    expect(isValidTimeZone("Australia/Lord_Howe")).toBe(true);
    expect(isValidTimeZone("Africa/Casablanca")).toBe(true);
    expect(isValidTimeZone("Not/AZone")).toBe(false);
    expect(isValidTimeZone("")).toBe(false);
  });
});

// Release review 2, WS3 F6 (probe P5): 20,000 case variants of one zone were all accepted and each
// cached its own formatter, about 77 MB of memory a caller could grow at will over HTTP.
describe("zone canonicalisation and the bounded formatter cache", () => {
  const BASE = "America/Argentina/ComodRivadavia";
  /** The zone name with the letters whose bit is set in mask upper-cased, the rest lower-cased. */
  const variant = (mask: number) =>
    Array.from(BASE, (char, index) => ((mask >>> index) & 1 ? char.toUpperCase() : char.toLowerCase())).join("");

  it("canonicalises case variants and aliases, and rejects unknown zones", () => {
    expect(canonicalTimeZone("europe/paris")).toBe("Europe/Paris");
    expect(canonicalTimeZone("EUROPE/PARIS")).toBe("Europe/Paris");
    expect(canonicalTimeZone("utc")).toBe("UTC");
    expect(canonicalTimeZone("Not/AZone")).toBeNull();
    expect(() => offsetMinutes(0, "Not/AZone")).toThrow(new RangeError("Invalid time zone: Not/AZone"));
    // A cached alias answers the same, and formatting through it uses the canonical zone.
    expect(canonicalTimeZone("europe/paris")).toBe("Europe/Paris");
    expect(formatLocalIso(Date.UTC(2026, 6, 1), "eUrOpE/pArIs")).toBe("2026-07-01T02:00:00+02:00");
  });

  propTest.prop([fc.uniqueArray(fc.integer({ min: 0, max: 2 ** 31 - 1 }), { minLength: 1, maxLength: 400 })], {
    numRuns: 25
  })("N case variants share one formatter, and neither cache passes its cap", (masks) => {
    const canonical = canonicalTimeZone(BASE) as string;
    const before = zoneCacheKeys().formatters.length;
    for (const mask of masks) {
      expect(canonicalTimeZone(variant(mask))).toBe(canonical);
      expect(isValidTimeZone(variant(mask))).toBe(true);
      expect(offsetMinutes(Date.UTC(2026, 0, 1), variant(mask))).toBe(-180);
      const keys = zoneCacheKeys();
      expect(keys.formatters.length).toBeLessThanOrEqual(MAX_CACHED_ZONES);
      expect(keys.names.length).toBeLessThanOrEqual(MAX_CACHED_ZONES);
    }
    // The variants added no formatter: they all resolve to the one already cached.
    expect(zoneCacheKeys().formatters.length).toBe(before);
    // Formatters are keyed by the canonical name only, never by a spelling a caller sent.
    expect(zoneCacheKeys().formatters).toContain(canonical);
    expect(zoneCacheKeys().formatters.filter((zone) => zone.toLowerCase() === BASE.toLowerCase())).toEqual([]);
  });

  it("evicts the least recently used zone once the cap is reached, and rebuilds it on demand", () => {
    const zones = Intl.supportedValuesOf("timeZone").slice(0, MAX_CACHED_ZONES + 20);
    for (const zone of zones) expect(isValidTimeZone(zone)).toBe(true);
    const full = zoneCacheKeys();
    expect([full.formatters.length, full.names.length]).toEqual([MAX_CACHED_ZONES, MAX_CACHED_ZONES]);
    // The first zone was evicted from both; using it again rebuilds it as the newest entry.
    const first = zones[0] as string;
    expect(full.names).not.toContain(first);
    expect(full.formatters).not.toContain(first);
    expect(formatLocalIso(0, first)).toMatch(/^19(69|70)-/);
    expect(zoneCacheKeys().formatters.at(-1)).toBe(first);
    expect(zoneCacheKeys().formatters).toHaveLength(MAX_CACHED_ZONES);
  });

  it("rebuilds a formatter evicted while its spelling stayed cached", () => {
    const others = Intl.supportedValuesOf("timeZone")
      .slice(150, 150 + MAX_CACHED_ZONES + 10)
      .filter((zone) => zone !== "Asia/Tokyo");
    expect(canonicalTimeZone("asia/tokyo")).toBe("Asia/Tokyo");
    for (const zone of others.slice(0, -10)) canonicalTimeZone(zone);
    canonicalTimeZone("asia/tokyo"); // refreshes the spelling, not the formatter
    for (const zone of others.slice(-10)) canonicalTimeZone(zone);
    expect(zoneCacheKeys().names).toContain("asia/tokyo");
    expect(zoneCacheKeys().formatters).not.toContain("Asia/Tokyo");
    expect(formatLocalIso(Date.UTC(2026, 0, 1), "asia/tokyo")).toBe("2026-01-01T09:00:00+09:00");
    expect(zoneCacheKeys().formatters.at(-1)).toBe("Asia/Tokyo");
  });

  it("evicts least recently used first: a zone used again outlives older ones", () => {
    const zones = Intl.supportedValuesOf("timeZone").slice(289, 289 + MAX_CACHED_ZONES);
    for (const zone of zones) canonicalTimeZone(zone);
    const [kept, dropped] = zones as [string, string];
    canonicalTimeZone(kept);
    expect(zoneCacheKeys().names.at(-1)).toBe(kept);
    formatLocalIso(0, kept);
    expect(zoneCacheKeys().formatters.at(-1)).toBe(kept);
    const extra = Intl.supportedValuesOf("timeZone").slice(0, MAX_CACHED_ZONES - 1);
    expect(zones).toHaveLength(MAX_CACHED_ZONES);
    for (const zone of extra) formatLocalIso(0, zone);
    const { formatters, names } = zoneCacheKeys();
    expect(names).toContain(kept);
    expect(names).not.toContain(dropped);
    expect(formatters).toContain(kept);
    expect(formatters).not.toContain(dropped);
    expect([formatters.length, names.length]).toEqual([MAX_CACHED_ZONES, MAX_CACHED_ZONES]);
  });
});

describe("epoch unit guards", () => {
  it.each([
    [1_765_000_000, "s"],
    [1_765_000_000_000, "ms"],
    [99_999_999_999, "s"],
    [100_000_000_000, "ms"],
    [-100_000_000_000, "ms"],
    [0, "s"]
  ] as const)("%d is %s", (value, unit) => {
    expect(detectEpochUnit(value)).toBe(unit);
  });

  it("converts either unit", () => {
    expect(toEpochMs(1_765_000_000)).toBe(1_765_000_000_000);
    expect(toEpochMs(1_765_000_000_123)).toBe(1_765_000_000_123);
    expect(toEpochSeconds(1_765_000_000_999)).toBe(1_765_000_000);
    expect(toEpochSeconds(1_765_000_000)).toBe(1_765_000_000);
  });

  propTest.prop([fc.integer({ min: Date.UTC(2000, 0, 1) / 1000, max: Date.UTC(2099, 0, 1) / 1000 })])(
    "seconds and the same instant in ms agree",
    (seconds) => {
      expect(toEpochSeconds(seconds)).toBe(seconds);
      expect(toEpochSeconds(seconds * 1000)).toBe(seconds);
    }
  );

  it("bounds plausible VRM timestamps", () => {
    expect(isPlausibleEpochMs(Date.UTC(2000, 0, 1))).toBe(true);
    expect(isPlausibleEpochMs(Date.UTC(2000, 0, 1) - 1)).toBe(false);
    expect(isPlausibleEpochMs(Date.UTC(2100, 0, 1) - 1)).toBe(true);
    expect(isPlausibleEpochMs(Date.UTC(2100, 0, 1))).toBe(false);
    expect(isPlausibleEpochMs(1_765_000_000)).toBe(false);
    expect(isPlausibleEpochMs(Number.NaN)).toBe(false);
  });
});
