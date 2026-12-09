import { fc, test as propTest } from "@fast-check/vitest";
import { describe, expect, it } from "vitest";
import { loadFixture } from "../../test/support/fixtures.js";
import { localIsoIn } from "../../test/support/zone.js";
import { PRESETS } from "../time.js";
import { VrmError } from "../vrm/errors.js";
import { OverallStatsResponse, StatsResponse } from "../vrm/endpoints/stats.js";
import {
  MAX_SPAN_BY_INTERVAL,
  OverallStatsDto,
  SUMMARY_MAX_POINTS,
  SUMMARY_POINT_BUDGET,
  DST_SLACK_MS,
  StatsDto,
  assertIntervalSpan,
  assertMaxSpan,
  checkRangeInput,
  checkUnixSeconds,
  downsample,
  formatSpan,
  readPoints,
  requireCodesForCustom,
  resolveRange,
  toOverallStatsDto,
  toRangeDto,
  toStatsDto
} from "./stats.js";
import type { RangeDto, StatsContext } from "./stats.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const DAY = 86_400_000;

const thrown = (fn: () => unknown): VrmError => {
  try {
    fn();
  } catch (error) {
    return error as VrmError;
  }
  throw new Error("expected a throw");
};

describe("checkUnixSeconds", () => {
  it("accepts plausible seconds and returns ms", () => {
    expect(checkUnixSeconds("start", 1796664326)).toBe(1796664326000);
    expect(checkUnixSeconds("start", Date.UTC(2000, 0, 1) / 1000)).toBe(Date.UTC(2000, 0, 1));
  });

  it("rejects milliseconds with the corrected value in the hint", () => {
    const error = thrown(() => checkUnixSeconds("end", 1796664326123));
    expect(error).toBeInstanceOf(VrmError);
    expect(error).toMatchObject({
      code: "bad_request",
      what: "end looks like milliseconds",
      why: "1796664326123 is past the year 5000 when read as Unix seconds",
      hint: "Pass Unix seconds: end=1796664326."
    });
    expect(thrown(() => checkUnixSeconds("end", -1e11)).what).toBe("end looks like milliseconds");
    expect(thrown(() => checkUnixSeconds("end", 1e11 - 1)).what).toBe("end is out of range");
  });

  it("rejects seconds outside 2000 to 2100", () => {
    const error = thrown(() => checkUnixSeconds("start", 1000));
    expect(error).toMatchObject({
      code: "bad_request",
      what: "start is out of range",
      why: "1000 is not between 2000-01-01 and 2100-01-01 as Unix seconds",
      hint: "Pass Unix seconds, for example start=1767225600 for 2026-01-01T00:00:00Z, or use preset."
    });
    expect(thrown(() => checkUnixSeconds("start", Date.UTC(2000, 0, 1) / 1000 - 1)).code).toBe("bad_request");
    expect(thrown(() => checkUnixSeconds("start", Date.UTC(2100, 0, 1) / 1000)).code).toBe("bad_request");
    expect(checkUnixSeconds("start", Date.UTC(2100, 0, 1) / 1000 - 1)).toBe(Date.UTC(2100, 0, 1) - 1000);
  });
});

describe("checkRangeInput and resolveRange", () => {
  it("rejects preset together with start or end", () => {
    for (const extra of [{ start: 1796000000 }, { end: 1796000000 }]) {
      expect(
        thrown(() => {
          checkRangeInput({ preset: "today", ...extra });
        })
      ).toMatchObject({
        code: "bad_request",
        what: "Conflicting time range",
        hint: "Pass either preset or start/end, not both."
      });
    }
  });

  it("checks start and end for milliseconds before any lookup", () => {
    expect(
      thrown(() => {
        checkRangeInput({ start: 1796664326000 });
      }).what
    ).toBe("start looks like milliseconds");
    expect(
      thrown(() => {
        checkRangeInput({ end: 1796664326000 });
      }).what
    ).toBe("end looks like milliseconds");
    expect(() => {
      checkRangeInput({});
    }).not.toThrow();
  });

  it("resolves presets in the given zone", () => {
    expect(resolveRange({ preset: "yesterday" }, "Europe/Paris", NOW, DAY)).toEqual({
      startMs: Date.UTC(2026, 11, 5, 23),
      endMs: Date.UTC(2026, 11, 6, 23),
      preset: "yesterday"
    });
  });

  it("defaults to the span before now, fills a missing start or end, and keeps explicit values", () => {
    expect(resolveRange({}, "UTC", NOW, DAY)).toEqual({ startMs: NOW - DAY, endMs: NOW, preset: null });
    expect(resolveRange({ start: NOW / 1000 - 3600 }, "UTC", NOW, DAY)).toEqual({
      startMs: NOW - 3_600_000,
      endMs: NOW,
      preset: null
    });
    expect(resolveRange({ end: NOW / 1000 - 3600 }, "UTC", NOW, DAY)).toEqual({
      startMs: NOW - 3_600_000 - DAY,
      endMs: NOW - 3_600_000,
      preset: null
    });
    expect(resolveRange({ start: 1796000000, end: 1796000060 }, "UTC", NOW, DAY)).toEqual({
      startMs: 1796000000000,
      endMs: 1796000060000,
      preset: null
    });
  });

  it("rejects an empty or reversed range", () => {
    for (const input of [
      { start: 1796000000, end: 1796000000 },
      { start: 1796000060, end: 1796000000 }
    ]) {
      expect(thrown(() => resolveRange(input, "UTC", NOW, DAY))).toMatchObject({
        code: "bad_request",
        what: "Empty time range",
        why: "end is not after start"
      });
    }
  });

  propTest.prop([fc.constantFrom(...PRESETS), fc.constantFrom("UTC", "Australia/Lord_Howe", "America/Santiago")])(
    "every preset gives a non-empty range ending at or before now",
    (preset, zone) => {
      const range = resolveRange({ preset }, zone, NOW, DAY);
      expect(range.startMs).toBeLessThan(range.endMs);
      expect(range.endMs).toBeLessThanOrEqual(NOW);
    }
  );
});

describe("span limits", () => {
  const range = (days: number) => ({ startMs: 0, endMs: days * DAY, preset: null });

  it("follows the spec's per-interval maximum", () => {
    expect(MAX_SPAN_BY_INTERVAL).toEqual({
      "15mins": 31 * DAY,
      hours: 31 * DAY,
      "2hours": 31 * DAY,
      days: 180 * DAY,
      weeks: 140 * DAY,
      months: 731 * DAY,
      years: 1827 * DAY
    });
  });

  it("accepts the maximum plus one DST hour and rejects one second more, naming the exact span", () => {
    expect(DST_SLACK_MS).toBe(3_600_000);
    expect(() => {
      assertIntervalSpan({ startMs: 0, endMs: 31 * DAY + DST_SLACK_MS, preset: null }, "hours");
    }).not.toThrow();
    const error = thrown(() => {
      assertIntervalSpan({ startMs: 0, endMs: 31 * DAY + DST_SLACK_MS + 1000, preset: null }, "hours");
    });
    expect(error).toMatchObject({
      code: "bad_request",
      what: "Time range too long",
      why: "31 days 1 hour 1 minute requested; interval=hours allows at most 31 days",
      hint: "Ask for a shorter range or split it into several calls."
    });
    expect(() => {
      assertMaxSpan(range(2), DAY, "x");
    }).toThrow(/2 days requested; x/);
  });

  it("formats spans as days, hours and minutes, rounded up to the minute", () => {
    expect(formatSpan(DAY)).toBe("1 day");
    expect(formatSpan(32 * DAY)).toBe("32 days");
    expect(formatSpan(31 * DAY + 2 * 3_600_000)).toBe("31 days 2 hours");
    expect(formatSpan(DAY + 3_600_000 + 60_000)).toBe("1 day 1 hour 1 minute");
    expect(formatSpan(2 * 3_600_000 + 1)).toBe("0 days 2 hours 1 minute");
    expect(formatSpan(30 * 60_000)).toBe("0 days 30 minutes");
  });
});

describe("span limits across daylight saving time (regression WS2 F1)", () => {
  const NOV_15 = Date.UTC(2026, 10, 15, 12);
  const span = (zone: string, preset: "lastMonth" | "thisMonth", nowMs: number) =>
    resolveRange({ preset }, zone, nowMs, DAY);

  it.each(["hours", "15mins"] as const)("accepts lastMonth (October, 745 h) in Europe/Paris with %s", (interval) => {
    const range = span("Europe/Paris", "lastMonth", NOV_15);
    expect(range.endMs - range.startMs).toBe(745 * 3_600_000);
    expect(() => {
      assertIntervalSpan(range, interval);
    }).not.toThrow();
  });

  it("accepts thisMonth late on 31 October in Europe/Paris", () => {
    const range = span("Europe/Paris", "thisMonth", Date.UTC(2026, 9, 31, 22, 30));
    expect(range.endMs - range.startMs).toBeGreaterThan(31 * DAY);
    expect(() => {
      assertIntervalSpan(range, "hours");
    }).not.toThrow();
  });

  it("accepts lastMonth across the southern-hemisphere DST end (America/Santiago, May 2018)", () => {
    const range = span("America/Santiago", "lastMonth", Date.UTC(2018, 5, 15, 12));
    expect(range.endMs - range.startMs).toBe(745 * 3_600_000);
    expect(() => {
      assertIntervalSpan(range, "hours");
    }).not.toThrow();
  });

  it("accepts lastMonth in every zone and month of a year, and still rejects 32 days", () => {
    for (const zone of ["Europe/Paris", "America/New_York", "Australia/Sydney", "Pacific/Auckland", "UTC"]) {
      for (let month = 0; month < 12; month++) {
        const range = span(zone, "lastMonth", Date.UTC(2026, month, 15, 12));
        expect(() => {
          assertIntervalSpan(range, "15mins");
        }).not.toThrow();
      }
    }
    expect(() => {
      assertIntervalSpan({ startMs: 0, endMs: 32 * DAY, preset: null }, "hours");
    }).toThrow(/32 days requested/);
  });
});

describe("requireCodesForCustom", () => {
  it("requires attributeCodes only for type=custom", () => {
    expect(
      thrown(() => {
        requireCodesForCustom("custom", undefined);
      })
    ).toMatchObject({
      code: "bad_request",
      what: "attributeCodes is required for type=custom"
    });
    expect(() => {
      requireCodesForCustom("custom", ["bs"]);
    }).not.toThrow();
    expect(() => {
      requireCodesForCustom("venus", undefined);
    }).not.toThrow();
  });
});

describe("toRangeDto", () => {
  it("gives ISO UTC, local times and the zone", () => {
    expect(
      toRangeDto(
        { startMs: Date.UTC(2026, 6, 1, 22), endMs: Date.UTC(2026, 6, 2, 22), preset: "yesterday" },
        "Europe/Paris",
        "site"
      )
    ).toEqual({
      start: "2026-07-02T00:00:00+02:00",
      end: "2026-07-03T00:00:00+02:00",
      timeZone: "Europe/Paris",
      tzSource: "site",
      preset: "yesterday"
    });
  });
});

describe("readPoints", () => {
  it("reads [ts, mean, min, max] and drops points without a time or a mean", () => {
    expect(
      readPoints([
        [1000, 5, 4, 6],
        [2000, 7],
        [3000, null],
        [null, 1],
        [4000, Number.NaN],
        [5000, 1, null, 2]
      ])
    ).toEqual([
      { t: 1000, mean: 5, min: 4, max: 6 },
      { t: 2000, mean: 7, min: null, max: null },
      { t: 5000, mean: 1, min: null, max: 2 }
    ]);
  });
});

describe("downsample", () => {
  const points = (values: number[]) => values.map((mean, index) => ({ t: index * 1000, mean, min: null, max: null }));

  it("returns the points unchanged when they fit", () => {
    expect(downsample(points([1, 2, 3]), 3)).toEqual(points([1, 2, 3]));
  });

  it("averages equal-count buckets, keeping each bucket's first time and its extremes", () => {
    expect(downsample(points([1, 3, 5, 7, 9, 11]), 3)).toEqual([
      { t: 0, mean: 2, min: 1, max: 3 },
      { t: 2000, mean: 6, min: 5, max: 7 },
      { t: 4000, mean: 10, min: 9, max: 11 }
    ]);
    expect(
      downsample(
        [
          { t: 0, mean: 5, min: 1, max: 9 },
          { t: 1, mean: 6, min: 2, max: 8 }
        ],
        1
      )
    ).toEqual([{ t: 0, mean: 5.5, min: 1, max: 9 }]);
  });

  propTest.prop([
    fc.array(fc.double({ min: -1e6, max: 1e6, noNaN: true }), { minLength: 1, maxLength: 400 }),
    fc.integer({ min: 1, max: 120 })
  ])("keeps at most limit points, in time order, each mean within its bucket's min and max", (values, limit) => {
    const out = downsample(points(values), limit);
    expect(out.length).toBe(Math.min(limit, values.length));
    expect(out.map((point) => point.t)).toEqual([...out.map((point) => point.t)].sort((a, b) => a - b));
    expect(out[0]?.t).toBe(0);
    for (const point of out) {
      expect(point.mean).toBeGreaterThanOrEqual((point.min ?? point.mean) - 1e-6);
      expect(point.mean).toBeLessThanOrEqual((point.max ?? point.mean) + 1e-6);
    }
    expect(Math.min(...out.map((point) => point.min ?? point.mean)) === Math.min(...values)).toBe(true);
    expect(Math.max(...out.map((point) => point.max ?? point.mean)) === Math.max(...values)).toBe(true);
  });
});

const RANGE: RangeDto = toRangeDto({ startMs: NOW - DAY, endMs: NOW, preset: null }, "Africa/Casablanca", "site");
const context = (detail: "summary" | "full" = "summary"): StatsContext => ({
  idSite: 151734,
  type: "live_feed",
  interval: "hours",
  detail,
  range: RANGE,
  timeZone: "Africa/Casablanca",
  locationPrecision: "none"
});
const stats = (name: string) => StatsResponse.parse(loadFixture("stats", name).body);

describe("toStatsDto", () => {
  it("maps the demo-live live_feed series with totals, units untouched and 3 decimals", () => {
    const dto = toStatsDto(stats("live-feed-hours"), context());
    expect(StatsDto.parse(dto)).toEqual(dto);
    expect(dto.series.map((series) => [series.code, series.hasData, series.pointCount, series.total])).toEqual([
      ["Pdc", true, 24, 2699.917],
      ["bs", true, 24, 2395.727],
      ["bv", true, 24, 326.763],
      ["total_solar_yield", false, 0, 0],
      ["total_consumption", false, 0, 0],
      ["total_genset", false, 0, 0],
      ["grid_history_to", false, 0, 0],
      ["grid_history_from", false, 0, 0],
      ["iOI1", false, 0, null]
    ]);
    const bs = dto.series[1] as StatsDto["series"][number];
    expect(bs).toMatchObject({ instance: null, downsampled: false, min: 99.7, max: 99.9 });
    expect(bs.points).toHaveLength(24);
    expect(bs.points[0]).toEqual({
      ts: localIsoIn("Africa/Casablanca", Date.UTC(2026, 11, 6, 17, 25, 26)),
      value: 99.822,
      min: 99.7,
      max: 99.9
    });
    expect(bs.last).toEqual(bs.points[23]);
    expect(dto.series[3]).toMatchObject({ min: null, max: null, mean: null, last: null, points: [] });
  });

  it("splits per instance and keeps codes that only have totals", () => {
    const dto = toStatsDto(stats("venus-show-instance"), { ...context(), type: "venus" });
    expect([...new Set(dto.series.map((series) => series.instance))]).toEqual([0, 24, 25, 28, 29]);
    const temperature = dto.series.find((series) => series.instance === 24 && series.code === "tsT");
    expect(temperature).toMatchObject({ hasData: true, total: -108 });
    const totalsOnly = dto.series.find((series) => series.instance === 24 && series.code === "ac_loads");
    expect(totalsOnly).toMatchObject({ hasData: false, total: 0, pointCount: 0 });
  });

  it("adds instances that appear only in totals", () => {
    const dto = toStatsDto({ success: true, records: [], totals: [{ instance: 4, totals: { kwh: 2.5 } }] }, context());
    expect(dto.series).toEqual([expect.objectContaining({ code: "kwh", instance: 4, hasData: false, total: 2.5 })]);
  });

  it("reads records keyed by instance id and handles a response without totals", () => {
    const dto = toStatsDto(
      { success: true, records: { "7": { instance: 7, stats: { bs: [[1000, 50]] } } } },
      context()
    );
    expect(dto.series).toEqual([expect.objectContaining({ code: "bs", instance: 7, total: null, mean: 50 })]);
    expect(toStatsDto({ success: true, records: {} }, context()).series).toEqual([]);
  });

  it("uses the mean when VRM sends no min or max", () => {
    const dto = toStatsDto(
      {
        success: true,
        records: {
          kwh: [
            [1000, 2],
            [2000, 4]
          ]
        },
        totals: { kwh: 6 }
      },
      context()
    );
    expect(dto.series[0]).toMatchObject({ min: 2, max: 4, mean: 3, total: 6 });
  });

  it("summary keeps at most 96 points per series and 480 overall; full keeps everything", () => {
    const many = (count: number) => Array.from({ length: count }, (_, index) => [index * 1000, index]);
    const one = toStatsDto({ success: true, records: { a: many(500) } }, context());
    expect(one.series[0]).toMatchObject({ pointCount: 500, downsampled: true, mean: 249.5, min: 0, max: 499 });
    expect(one.series[0]?.points).toHaveLength(SUMMARY_MAX_POINTS);
    expect(one.series[0]?.last?.value).toBe(499);

    const ten = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`c${index}`, many(100)]));
    const split = toStatsDto({ success: true, records: { ...ten, empty: false } }, context());
    expect(split.series.reduce((sum, series) => sum + series.points.length, 0)).toBe(SUMMARY_POINT_BUDGET);

    const hundred = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`c${index}`, many(20)]));
    expect(toStatsDto({ success: true, records: hundred }, context()).series[0]?.points).toHaveLength(8);

    const full = toStatsDto({ success: true, records: { a: many(500) } }, context("full"));
    expect(full.series[0]).toMatchObject({ downsampled: false });
    expect(full.series[0]?.points).toHaveLength(500);
  });
});

describe("toOverallStatsDto", () => {
  it("maps the demo-live periods in today, week, month, year order with percentages", () => {
    const dto = toOverallStatsDto(OverallStatsResponse.parse(loadFixture("stats", "overall-kwh").body), {
      idSite: 151734,
      type: "kwh",
      locationPrecision: "none"
    });
    expect(OverallStatsDto.parse(dto)).toEqual(dto);
    expect(dto).toEqual({
      idSite: 151734,
      type: "kwh",
      periods: [
        { period: "today", totals: [{ code: "kwh", total: null, percent: 0 }] },
        { period: "week", totals: [{ code: "kwh", total: 0.018, percent: 100 }] },
        { period: "month", totals: [{ code: "kwh", total: 0.018, percent: 100 }] },
        { period: "year", totals: [{ code: "kwh", total: 391.049, percent: 100 }] }
      ],
      locationWithheld: 0
    });
  });

  it("keeps every code of the venus set and null for codes without data", () => {
    const dto = toOverallStatsDto(OverallStatsResponse.parse(loadFixture("stats", "overall-venus").body), {
      idSite: 151734,
      type: "venus",
      locationPrecision: "none"
    });
    const year = dto.periods.find((period) => period.period === "year");
    expect(year?.totals.find((total) => total.code === "Pdc")).toEqual({ code: "Pdc", total: 489390.039, percent: 7 });
    expect(year?.totals.find((total) => total.code === "evp")).toEqual({ code: "evp", total: null, percent: 0 });
  });

  it("returns no periods for the empty records array VRM sends for legacy types", () => {
    const raw = OverallStatsResponse.parse(loadFixture("stats", "overall-legacy-today").body);
    expect(toOverallStatsDto(raw, { idSite: 1, type: "kwh", locationPrecision: "none" }).periods).toEqual([]);
  });

  it("tolerates a period without percentages", () => {
    const dto = toOverallStatsDto(
      { success: true, records: { month: { totals: { kwh: 1 } } } },
      { idSite: 1, type: "kwh", locationPrecision: "none" }
    );
    expect(dto.periods).toEqual([{ period: "month", totals: [{ code: "kwh", total: 1, percent: null }] }]);
  });
});

describe("location policy on stats and overall stats (ADR-005)", () => {
  const T = NOW / 1000;
  const raw = {
    success: true as const,
    records: {
      lt: [
        [T * 1000, 47.123456, 47.1, 47.2],
        [T * 1000 + 3_600_000, 47.123499, null, null]
      ],
      lg: [[T * 1000, 8.654321]],
      speed: [[T * 1000, 12.5]],
      bs: [[T * 1000, 80]]
    },
    totals: { lt: 94.246955, bs: 80 }
  };

  it("drops every location series at none and counts it", () => {
    const dto = toStatsDto(raw, context());
    expect(dto.series.map((one) => one.code)).toEqual(["bs"]);
    expect(dto.locationWithheld).toBe(3);
    expect(JSON.stringify(dto)).not.toMatch(/47\.|8\.65|12\.5|94\./);
  });

  it("rounds latitude and longitude to city precision and drops speed at city", () => {
    const dto = toStatsDto(raw, { ...context("full"), locationPrecision: "city" });
    const lt = dto.series.find((one) => one.code === "lt");
    expect(dto.series.map((one) => one.code)).toEqual(["lt", "lg", "bs"]);
    expect(lt).toMatchObject({ total: null, min: 47.1, max: 47.2, mean: 47.12, last: { value: 47.12, min: null } });
    expect(lt?.points.map((point) => [point.value, point.min, point.max])).toEqual([
      [47.12, 47.1, 47.2],
      [47.12, null, null]
    ]);
    expect(dto.series.find((one) => one.code === "lg")?.points[0]?.value).toBe(8.65);
    expect(dto.series.find((one) => one.code === "bs")?.points[0]?.value).toBe(80);
    expect(dto.locationWithheld).toBe(1);
  });

  it("rounds a series without data or total at city without inventing values", () => {
    const dto = toStatsDto({ success: true, records: { lg: false } }, { ...context(), locationPrecision: "city" });
    expect(dto.series).toEqual([
      expect.objectContaining({ code: "lg", total: null, mean: null, last: null, points: [] })
    ]);
  });

  it("returns location series unchanged at exact", () => {
    const dto = toStatsDto(raw, { ...context("full"), locationPrecision: "exact" });
    expect(dto.series.find((one) => one.code === "lt")?.points[0]?.value).toBe(47.123);
    expect(dto.locationWithheld).toBe(0);
  });

  const overall = {
    success: true as const,
    records: {
      today: { totals: { lt: 47.123456, alt: 3, Pdc: 5 }, percentages: { lt: 10, Pdc: 90 } },
      year: { totals: { lt: 47.123456, course: 270 } }
    }
  };

  it("drops location totals at none and counts each code once", () => {
    const dto = toOverallStatsDto(overall, { idSite: 1, type: "custom", locationPrecision: "none" });
    expect(dto.periods.map((period) => period.totals.map((total) => total.code))).toEqual([["alt", "Pdc"], []]);
    expect(dto.locationWithheld).toBe(2);
  });

  it("withholds location totals at city too (a total is a sum, not a coordinate) and keeps them at exact", () => {
    const city = toOverallStatsDto(overall, { idSite: 1, type: "custom", locationPrecision: "city" });
    expect(city.periods.map((period) => period.totals.map((total) => total.code))).toEqual([["alt", "Pdc"], []]);
    expect(city.locationWithheld).toBe(2);
    const exact = toOverallStatsDto(overall, { idSite: 1, type: "custom", locationPrecision: "exact" });
    expect(exact.periods[0]?.totals[0]?.total).toBe(47.123);
    expect(exact.locationWithheld).toBe(0);
  });
});

describe("city precision never returns more than city precision (security review, stats)", () => {
  // Every number the series returns for a latitude/longitude code must be a city-rounded value or
  // null, and no combination of them may recover more: the total (a sum) is null, so
  // total / pointCount cannot give back the exact mean position.
  const isCityValue = (value: number | null) =>
    value === null || Math.abs(value * 100 - Math.round(value * 100)) < 1e-6;
  const coordinate = fc.double({ min: -90, max: 90, noNaN: true, noDefaultInfinity: true });

  propTest.prop([
    fc.array(fc.tuple(coordinate, fc.option(coordinate), fc.option(coordinate)), { minLength: 1, maxLength: 300 }),
    fc.constantFrom("summary" as const, "full" as const)
  ])("for any lt series", (values, detail) => {
    const T = NOW;
    const records = { lt: values.map(([mean, min, max], index) => [T + index * 3_600_000, mean, min, max]) };
    const totals = { lt: values.reduce((sum, [mean]) => sum + mean, 0) };
    const dto = toStatsDto({ success: true, records, totals }, { ...context(detail), locationPrecision: "city" });
    const lt = dto.series[0] as (typeof dto.series)[number];
    expect(lt.total).toBeNull();
    const numbers = [
      lt.min,
      lt.max,
      lt.mean,
      ...[lt.last, ...lt.points].flatMap((point) => (point === null ? [] : [point.value, point.min, point.max]))
    ];
    expect(numbers.every(isCityValue), JSON.stringify(numbers)).toBe(true);
  });
});
