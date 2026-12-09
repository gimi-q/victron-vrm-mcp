/**
 * stats domain DTOs: time series and period totals as the model sees them, plus the time-range
 * rules shared with the reports domain (presets in the site's zone, Unix seconds with a guard
 * against milliseconds, per-interval limits).
 *
 * Owner: B1-B.
 */
import * as z from "zod";
import { MS_THRESHOLD, PLAUSIBLE_MS, formatLocalIso, resolvePreset } from "../time.js";
import { finiteOrNull, round } from "../units.js";
import { VrmError } from "../vrm/errors.js";
import { cityRound, locationAction, locationAttributeKind } from "./location.js";
import type { LocationPrecision } from "./location.js";
import type { Preset } from "../time.js";
import type { OverallStatsResponse, StatsInterval, StatsResponse } from "../vrm/endpoints/stats.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

// ---------------------------------------------------------------------------------------------
// Time ranges
// ---------------------------------------------------------------------------------------------

export interface RangeInput {
  readonly preset?: Preset | undefined;
  /** Unix seconds. */
  readonly start?: number | undefined;
  /** Unix seconds. */
  readonly end?: number | undefined;
}

export interface ResolvedRange {
  readonly startMs: number;
  readonly endMs: number;
  readonly preset: Preset | null;
}

const badRange = (what: string, why: string, hint: string) => new VrmError("bad_request", { what, why, hint });

/** Rejects millisecond and implausible epoch values with a hint that shows the fix. */
export function checkUnixSeconds(name: string, value: number): number {
  if (Math.abs(value) >= MS_THRESHOLD) {
    throw badRange(
      `${name} looks like milliseconds`,
      `${value} is past the year 5000 when read as Unix seconds`,
      `Pass Unix seconds: ${name}=${Math.floor(value / 1000)}.`
    );
  }
  const ms = value * 1000;
  if (ms < PLAUSIBLE_MS.min || ms >= PLAUSIBLE_MS.max) {
    throw badRange(
      `${name} is out of range`,
      `${value} is not between 2000-01-01 and 2100-01-01 as Unix seconds`,
      `Pass Unix seconds, for example ${name}=${Math.floor(Date.UTC(2026, 0, 1) / 1000)} for 2026-01-01T00:00:00Z, or use preset.`
    );
  }
  return ms;
}

/**
 * Checks the shape of a range request without needing the site's zone, so a bad request fails
 * before any VRM call: preset and start/end are exclusive, and start/end must be Unix seconds.
 */
export function checkRangeInput(input: RangeInput): void {
  if (input.preset !== undefined && (input.start !== undefined || input.end !== undefined)) {
    throw badRange(
      "Conflicting time range",
      "both preset and start/end were given",
      "Pass either preset or start/end, not both."
    );
  }
  if (input.start !== undefined) checkUnixSeconds("start", input.start);
  if (input.end !== undefined) checkUnixSeconds("end", input.end);
}

/**
 * Resolves preset or start/end into [startMs, endMs). With neither, the range is the
 * `defaultSpanMs` before now; with only start, it ends now; with only end, it starts
 * `defaultSpanMs` earlier.
 */
export function resolveRange(input: RangeInput, timeZone: string, nowMs: number, defaultSpanMs: number): ResolvedRange {
  checkRangeInput(input);
  if (input.preset !== undefined) {
    const range = resolvePreset(input.preset, timeZone, nowMs);
    return { startMs: range.startMs, endMs: range.endMs, preset: input.preset };
  }
  const end = input.end === undefined ? nowMs : input.end * 1000;
  const start = input.start === undefined ? end - defaultSpanMs : input.start * 1000;
  if (end <= start) {
    throw badRange("Empty time range", "end is not after start", "Pass an end later than start (both Unix seconds).");
  }
  return { startMs: start, endMs: end, preset: null };
}

/**
 * Slack allowed over every span limit. A site-local month or day that spans the end of daylight
 * saving time is one hour longer than its calendar length (October in Europe/Paris is 745 hours),
 * so a limit in whole days would refuse lastMonth every November without it.
 */
export const DST_SLACK_MS = HOUR_MS;

const plural = (count: number, unit: string): string => `${count} ${unit}${count === 1 ? "" : "s"}`;

/** A span as days, hours and minutes (rounded up to the minute), e.g. "31 days 2 hours". */
export function formatSpan(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  const parts = [
    plural(Math.floor(minutes / 1440), "day"),
    plural(Math.floor((minutes % 1440) / 60), "hour"),
    plural(minutes % 60, "minute")
  ];
  return [parts[0], ...parts.slice(1).filter((part) => !part.startsWith("0 "))].join(" ");
}

/** Throws bad_request when a range is longer than `maxMs` plus `slackMs`, saying the exact span. */
export function assertMaxSpan(range: ResolvedRange, maxMs: number, limit: string, slackMs = 0): void {
  const span = range.endMs - range.startMs;
  if (span > maxMs + slackMs) {
    throw badRange(
      "Time range too long",
      `${formatSpan(span)} requested; ${limit}`,
      "Ask for a shorter range or split it into several calls."
    );
  }
}

/** The VRM spec requires attributeCodes for type=custom. */
export function requireCodesForCustom(type: string, codes: readonly string[] | undefined): void {
  if (type === "custom" && codes === undefined) {
    throw new VrmError("bad_request", {
      what: "attributeCodes is required for type=custom",
      hint: 'Pass attributeCodes, e.g. ["bs", "Pdc"], or choose another type.'
    });
  }
}

/**
 * Throws bad_request when a range is longer than the spec allows for the interval, with
 * DST_SLACK_MS so that site-local months and days across a DST change still fit.
 */
export function assertIntervalSpan(range: ResolvedRange, interval: StatsInterval): void {
  const max = MAX_SPAN_BY_INTERVAL[interval];
  assertMaxSpan(range, max, `interval=${interval} allows at most ${max / DAY_MS} days`, DST_SLACK_MS);
}

/** The spec's maximum range per interval (StatsCommand.yaml). 2hours is not listed; hours' limit applies. */
export const MAX_SPAN_BY_INTERVAL: Readonly<Record<StatsInterval, number>> = {
  "15mins": 31 * DAY_MS,
  hours: 31 * DAY_MS,
  "2hours": 31 * DAY_MS,
  days: 180 * DAY_MS,
  weeks: 140 * DAY_MS,
  months: 731 * DAY_MS,
  years: 1827 * DAY_MS
};

export const RangeDto = z.object({
  start: z.string(),
  end: z.string(),
  timeZone: z.string(),
  tzSource: z.enum(["site", "utc-fallback", "request"]),
  preset: z.string().nullable()
});
export type RangeDto = z.infer<typeof RangeDto>;

export function toRangeDto(range: ResolvedRange, timeZone: string, source: RangeDto["tzSource"]): RangeDto {
  return {
    start: formatLocalIso(range.startMs, timeZone),
    end: formatLocalIso(range.endMs, timeZone),
    timeZone,
    tzSource: source,
    preset: range.preset
  };
}

// ---------------------------------------------------------------------------------------------
// Time series (GET /stats)
// ---------------------------------------------------------------------------------------------

/** Summary detail keeps at most this many points per series. */
export const SUMMARY_MAX_POINTS = 96;
/** ...and at most this many points over all series together (never fewer than 8 per series). */
export const SUMMARY_POINT_BUDGET = 480;
const SUMMARY_MIN_POINTS = 8;
const DECIMALS = 3;

export const PointDto = z.object({
  ts: z.string(),
  value: z.number(),
  min: z.number().nullable(),
  max: z.number().nullable()
});
export type PointDto = z.infer<typeof PointDto>;

export const SeriesDto = z.object({
  code: z.string(),
  instance: z.int().nullable().describe("Set with showInstance"),
  hasData: z.boolean(),
  total: z.number().nullable().describe("VRM's sum over the range"),
  pointCount: z.int().describe("Points VRM returned"),
  min: z.number().nullable(),
  max: z.number().nullable(),
  mean: z.number().nullable(),
  last: PointDto.nullable(),
  downsampled: z.boolean(),
  points: z.array(PointDto).describe("value is the mean; min/max null if VRM sent none")
});
export type SeriesDto = z.infer<typeof SeriesDto>;

export const StatsDto = z.object({
  idSite: z.int(),
  type: z.string(),
  interval: z.string(),
  detail: z.enum(["summary", "full"]),
  range: RangeDto,
  series: z.array(SeriesDto),
  locationWithheld: z.int().describe("GPS series hidden by VRM_LOCATION_PRECISION")
});
export type StatsDto = z.infer<typeof StatsDto>;

interface RawPoint {
  readonly t: number;
  readonly mean: number;
  readonly min: number | null;
  readonly max: number | null;
}

/** Reads VRM's [ts, mean, min?, max?] arrays, dropping points without a time or a mean. */
export function readPoints(raw: readonly (readonly (number | null)[])[]): RawPoint[] {
  return raw.flatMap((point) => {
    const t = finiteOrNull(point[0]);
    const mean = finiteOrNull(point[1]);
    if (t === null || mean === null) return [];
    return [{ t, mean, min: finiteOrNull(point[2]), max: finiteOrNull(point[3]) }];
  });
}

/**
 * Averages consecutive points into at most `limit` equal-count buckets. A bucket's time is its
 * first point's, its value the mean of the means, its min/max the extremes of its points.
 */
export function downsample(points: readonly RawPoint[], limit: number): RawPoint[] {
  if (points.length <= limit) return [...points];
  return Array.from({ length: limit }, (_, bucket) => {
    const slice = points.slice(
      Math.floor((bucket * points.length) / limit),
      Math.floor(((bucket + 1) * points.length) / limit)
    );
    const lows = slice.map((point) => point.min ?? point.mean);
    const highs = slice.map((point) => point.max ?? point.mean);
    return {
      t: (slice[0] as RawPoint).t,
      mean: slice.reduce((sum, point) => sum + point.mean, 0) / slice.length,
      min: Math.min(...lows),
      max: Math.max(...highs)
    };
  });
}

const r = (value: number | null) => round(value, DECIMALS);

function toPoint(point: RawPoint, timeZone: string): PointDto {
  return {
    ts: formatLocalIso(point.t, timeZone),
    value: r(point.mean) as number,
    min: r(point.min),
    max: r(point.max)
  };
}

type StatsList = Readonly<Record<string, readonly (readonly (number | null)[])[] | boolean>>;
type TotalsList = Readonly<Record<string, number | boolean | null>>;

interface Group<T> {
  readonly instance: number | null;
  readonly list: T;
}

/** VRM sends either one list, or a list per instance as an array or an object keyed by instance. */
function groups<T>(value: unknown, field: "stats" | "totals"): Group<T>[] {
  if (value === undefined) return [];
  const entries = Array.isArray(value) ? value : Object.values(value as object);
  const perInstance =
    entries.length > 0 &&
    entries.every((entry) => entry !== null && typeof entry === "object" && !Array.isArray(entry) && field in entry);
  if (Array.isArray(value) || perInstance) {
    return (entries as { instance: number; [key: string]: unknown }[]).map((entry) => ({
      instance: entry.instance,
      list: entry[field] as T
    }));
  }
  return [{ instance: null, list: value as T }];
}

export interface StatsContext {
  readonly idSite: number;
  readonly type: string;
  readonly interval: string;
  readonly detail: "summary" | "full";
  readonly range: RangeDto;
  readonly timeZone: string;
  readonly locationPrecision: LocationPrecision;
}

/** The location policy for a stats code. /stats and /overallstats name series by code only. */
const statsAction = (code: string, precision: LocationPrecision) =>
  locationAction(locationAttributeKind(code), precision);

const cityPoint = (point: PointDto): PointDto => ({
  ts: point.ts,
  value: cityRound(point.value) as number,
  min: cityRound(point.min),
  max: cityRound(point.max)
});

/**
 * A latitude or longitude series at city precision: every value that is itself a coordinate
 * (points, min, max, mean, last) is rounded. VRM's total is a sum of coordinates, not one, and
 * total / pointCount would give back the exact mean position, so it is withheld (null).
 */
function citySeries(series: SeriesDto): SeriesDto {
  return {
    ...series,
    total: null,
    min: cityRound(series.min),
    max: cityRound(series.max),
    mean: cityRound(series.mean),
    last: series.last === null ? null : cityPoint(series.last),
    points: series.points.map(cityPoint)
  };
}

export function toStatsDto(raw: StatsResponse, context: StatsContext): StatsDto {
  const totals = new Map(groups<TotalsList>(raw.totals, "totals").map((group) => [group.instance, group.list]));
  const statsGroups = groups<StatsList>(raw.records, "stats");
  for (const instance of totals.keys()) {
    if (!statsGroups.some((group) => group.instance === instance)) statsGroups.push({ instance, list: {} });
  }
  const series = statsGroups.flatMap(({ instance, list }) => {
    const instanceTotals = totals.get(instance) ?? {};
    const codes = [...new Set([...Object.keys(list), ...Object.keys(instanceTotals)])];
    return codes.map((code) => {
      const value = list[code];
      return { code, instance, points: readPoints(Array.isArray(value) ? value : []), total: instanceTotals[code] };
    });
  });
  const withData = series.filter((item) => item.points.length > 0).length;
  const limit =
    context.detail === "full"
      ? Number.POSITIVE_INFINITY
      : Math.min(
          SUMMARY_MAX_POINTS,
          Math.max(SUMMARY_MIN_POINTS, Math.floor(SUMMARY_POINT_BUDGET / Math.max(1, withData)))
        );

  const mapped = series.map(({ code, instance, points, total }): SeriesDto => {
    const kept = downsample(points, limit);
    const lows = points.map((point) => point.min ?? point.mean);
    const highs = points.map((point) => point.max ?? point.mean);
    const last = points.at(-1);
    return {
      code,
      instance,
      hasData: points.length > 0,
      total: r(finiteOrNull(total)),
      pointCount: points.length,
      min: points.length === 0 ? null : r(Math.min(...lows)),
      max: points.length === 0 ? null : r(Math.max(...highs)),
      mean: points.length === 0 ? null : r(points.reduce((sum, point) => sum + point.mean, 0) / points.length),
      last: last === undefined ? null : toPoint(last, context.timeZone),
      downsampled: kept.length < points.length,
      points: kept.map((point) => toPoint(point, context.timeZone))
    };
  });
  const shown = mapped.flatMap((one) => {
    const action = statsAction(one.code, context.locationPrecision);
    return action === "show" ? [one] : action === "round" ? [citySeries(one)] : [];
  });
  return {
    idSite: context.idSite,
    type: context.type,
    interval: context.interval,
    detail: context.detail,
    range: context.range,
    series: shown,
    locationWithheld: mapped.length - shown.length
  };
}

// ---------------------------------------------------------------------------------------------
// Period totals (GET /overallstats)
// ---------------------------------------------------------------------------------------------

export const PERIODS = ["today", "week", "month", "year"] as const;

export const OverallStatsDto = z.object({
  idSite: z.int(),
  type: z.string(),
  periods: z.array(
    z.object({
      period: z.enum(PERIODS),
      totals: z
        .array(z.object({ code: z.string(), total: z.number().nullable(), percent: z.number().nullable() }))
        .describe("total in the code's VRM unit; percent is VRM's integer share")
    })
  ),
  locationWithheld: z.int().describe("GPS codes hidden by VRM_LOCATION_PRECISION")
});
export type OverallStatsDto = z.infer<typeof OverallStatsDto>;

export function toOverallStatsDto(
  raw: OverallStatsResponse,
  context: { idSite: number; type: string; locationPrecision: LocationPrecision }
): OverallStatsDto {
  const records = Array.isArray(raw.records) ? {} : raw.records;
  const withheld = new Set<string>();
  const periods = PERIODS.flatMap((period) => {
    const frame = records[period];
    if (frame === undefined) return [];
    const percentages = frame.percentages ?? {};
    const totals = Object.entries(frame.totals).flatMap(([code, total]) => {
      // An overall total of a location code is a sum of coordinates, never a coordinate itself,
      // so it is withheld at city as well as at none (see citySeries).
      if (statsAction(code, context.locationPrecision) !== "show") {
        withheld.add(code);
        return [];
      }
      return [{ code, total: r(finiteOrNull(total)), percent: finiteOrNull(percentages[code]) }];
    });
    return [{ period, totals }];
  });
  return { idSite: context.idSite, type: context.type, periods, locationWithheld: withheld.size };
}
