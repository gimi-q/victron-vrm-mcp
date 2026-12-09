/**
 * Widgets domain DTOs: one normalised shape for every VRM dashboard widget.
 *
 * - records: one row per current value (summary and status widgets) or per state interval
 *   (state-history widgets), each with the attribute code, description, the value as VRM formats
 *   it, the raw value, the unit and an ISO 8601 UTC timestamp.
 * - series: one per attribute for the Graph widget, downsampled to at most maxPoints points.
 * - state histories keep the most recent maxIntervals intervals per attribute: a busy inverter
 *   logs about a thousand state changes a day (live demo: 939), which would not fit any budget.
 * - raw: the untouched VRM records, only on request and only when it fits in half the output
 *   budget, so a raw passthrough can never be what pushes a result over VRM_MAX_OUTPUT_BYTES.
 *
 * Runtime-agnostic: no Node imports.
 */
import * as z from "zod";
import { isPlausibleEpochMs, formatLocalIso } from "../time.js";
import { finiteOrNull, round } from "../units.js";
import { VrmError } from "../vrm/errors.js";
import { GraphEntry, StatesEntry, ValueEntry } from "../vrm/endpoints/widgets.js";
import { CITY_DECIMALS, isLocationAttribute, locationAttributeKind } from "./location.js";
import { downsample } from "./series.js";
import type { LocationKind, LocationPrecision } from "./location.js";
import type { WidgetName, WidgetResponse } from "../vrm/endpoints/widgets.js";

export const DEFAULT_MAX_POINTS = 300;
export const DEFAULT_MAX_INTERVALS = 50;
export const MAX_POINTS_LIMIT = 2000;
export const MAX_ATTRIBUTE_CODES = 10;

export const WidgetRecord = z.object({
  idDataAttribute: z.int(),
  code: z.string(),
  description: z.string().nullable(),
  formattedValue: z.string().nullable().describe("With unit; state label for states"),
  rawValue: z.union([z.number(), z.string()]).nullable(),
  unit: z.string().nullable().describe("Unit of rawValue"),
  ts: z.string().nullable().describe("Interval start for states"),
  endTs: z.string().nullable().describe("State interval end; null for current values")
});
export type WidgetRecord = z.infer<typeof WidgetRecord>;

export const WidgetPoint = z.object({
  ts: z.string(),
  value: z.number().nullable().describe("null for a gap")
});

export const WidgetSeries = z.object({
  idDataAttribute: z.int(),
  code: z.string(),
  description: z.string().nullable(),
  unit: z.string().nullable(),
  pointsTotal: z.int().min(0).describe("Before downsampling"),
  points: z.array(WidgetPoint)
});
export type WidgetSeries = z.infer<typeof WidgetSeries>;

export const WidgetDto = z.object({
  idSite: z.int().positive(),
  timeZone: z.string(),
  widget: z.string(),
  instance: z.int().nullable(),
  records: z.array(WidgetRecord).describe("Empty for Graph"),
  series: z.array(WidgetSeries).describe("Graph only"),
  downsampled: z.boolean().describe("A series downsampled or a state history cut"),
  note: z.string().nullable().describe("Why empty or partial"),
  raw: z.record(z.string(), z.unknown()).nullable()
});
export type WidgetDto = z.infer<typeof WidgetDto>;

export interface WidgetDtoOptions {
  readonly idSite: number;
  readonly widget: WidgetName;
  readonly instance: number | null;
  /** When VRM produced the response (epoch ms); anchors secondsAgo. */
  readonly asOfMs: number;
  readonly maxPoints: number;
  /** State widgets: the most recent intervals kept per attribute (>= 1). */
  readonly maxIntervals: number;
  readonly includeRaw: boolean;
  /** VRM_LOCATION_PRECISION: location attributes are dropped (none) or rounded (city). */
  readonly locationPrecision: LocationPrecision;
  /** VRM_MAX_OUTPUT_BYTES; raw is only included when it needs at most half of it. */
  readonly maxOutputBytes: number;
}

/**
 * The unit in a VRM format string: "%.2F V" -> "V", "%.1F %%" -> "%", "%s" -> null.
 * VRM writes the unit after a printf conversion.
 */
export function unitFromFormat(format: string | null | undefined): string | null {
  if (format === null || format === undefined) return null;
  const unit = format
    .replace(/%[-+ 0#]*\d*(?:\.\d+)?[a-zA-Z]/g, "")
    .replace(/%%/g, "%")
    .trim();
  return unit === "" ? null : unit;
}

/** Local ISO 8601 in UTC (+00:00) for a VRM Unix-seconds time, or null when it is missing or implausible. */
export function isoFromSeconds(seconds: number | null | undefined): string | null {
  return isoFromMs((seconds ?? Number.NaN) * 1000);
}

/** Local ISO 8601 in UTC for epoch ms, or null when it is NaN or outside 2000..2100. VRM's widget
 * endpoints do not name the site's zone, so widget times are UTC and the result says so in timeZone. */
function isoFromMs(ms: number): string | null {
  return isPlausibleEpochMs(ms) ? formatLocalIso(ms, "UTC") : null;
}

/** A raw value as a number when it is numeric ("13.4" -> 13.4), else the string, else null. */
function scalarValue(value: string | number | null | undefined): number | string | null {
  return finiteOrNull(value) ?? value ?? null;
}

type Meta = NonNullable<WidgetResponse["records"]["meta"]>;
type Enums = NonNullable<WidgetResponse["records"]["enums"]>;

function valueRecord(id: number, entry: ValueEntry, meta: Meta, asOfMs: number): WidgetRecord {
  // secondsAgo is relative to when VRM answered; a missing one gives NaN and so a null time.
  const tsMs = asOfMs - (entry.secondsAgo ?? Number.NaN) * 1000;
  return {
    idDataAttribute: id,
    code: entry.code,
    description: entry.dataAttributeName ?? meta[id]?.description ?? null,
    formattedValue: entry.formattedValue ?? null,
    rawValue: scalarValue(entry.rawValue ?? entry.value),
    unit: unitFromFormat(entry.formatWithUnit ?? meta[id]?.formatWithUnit),
    ts: isoFromMs(tsMs),
    endTs: null
  };
}

function stateRecords(id: number, entry: StatesEntry, meta: Meta, enums: Enums, maxIntervals: number): WidgetRecord[] {
  const labels = enums[id] ?? {};
  return Object.values(entry)
    .toSorted((a, b) => a[1] - b[1])
    .slice(-maxIntervals)
    .map((interval) => {
      const value = interval[0];
      const label = labels[String(value)];
      return {
        idDataAttribute: id,
        code: meta[id]?.code ?? String(id),
        description: meta[id]?.description ?? null,
        formattedValue: label === undefined ? (value === null ? null : String(value)) : String(label),
        rawValue: scalarValue(value),
        unit: unitFromFormat(meta[id]?.formatWithUnit),
        ts: isoFromSeconds(interval[1]),
        endTs: isoFromSeconds(interval[2])
      };
    });
}

function graphSeries(id: number, entry: GraphEntry, meta: Meta, maxPoints: number): WidgetSeries {
  const points = entry
    .map(([seconds, value]) => ({ ts: isoFromSeconds(seconds), value }))
    .filter((point): point is { ts: string; value: number | null } => point.ts !== null);
  return {
    idDataAttribute: id,
    code: meta[id]?.code ?? String(id),
    description: meta[id]?.description ?? null,
    unit: unitFromFormat(meta[id]?.formatWithUnit),
    pointsTotal: points.length,
    points: downsample(points, maxPoints)
  };
}

/**
 * Attribute ids in VRM's display order (attributeOrder) first, then ascending. Object.keys already
 * lists integer keys in ascending order, and toSorted is stable, so ties keep that order.
 */
export function orderedIds(data: Readonly<Record<string, unknown>>, order: readonly number[] | undefined): number[] {
  const ids = Object.keys(data)
    .filter((key) => /^\d+$/.test(key))
    .map(Number);
  const rank = (id: number) => {
    const index = order?.indexOf(id) ?? -1;
    return index === -1 ? Number.MAX_SAFE_INTEGER : index;
  };
  return ids.toSorted((a, b) => rank(a) - rank(b));
}

function utf8Bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/**
 * ADR-005 for widgets. none drops every location attribute; city keeps latitude and longitude
 * rounded to CITY_DECIMALS (about 1 km) and drops altitude, speed and course; exact keeps all.
 * Returns the records and series to show and how many attributes were held back or rounded.
 *
 * Fails closed: below exact, an attribute VRM sent without metadata (no meta entry and no name of
 * its own, e.g. a Graph series under a bare numeric id) cannot be shown to be harmless, so it is
 * withheld and counted in `withheld`.
 */
export function applyLocationPolicy(
  records: readonly WidgetRecord[],
  series: readonly WidgetSeries[],
  precision: LocationPrecision,
  /** What the attribute metadata says about an id, so a bare value cannot hide its kind. */
  metaKind: (idDataAttribute: number) => LocationKind | null = () => null,
  /** False for ids VRM sent without any metadata; those are withheld below exact. */
  identified: (idDataAttribute: number) => boolean = () => true
): { records: WidgetRecord[]; series: WidgetSeries[]; affected: number; withheld: number } {
  if (precision === "exact") return { records: [...records], series: [...series], affected: 0, withheld: 0 };
  let affected = 0;
  const unknown = new Set<number>();
  const keep = (item: WidgetRecord | WidgetSeries) => {
    if (!identified(item.idDataAttribute)) {
      unknown.add(item.idDataAttribute);
      return "drop";
    }
    const kind = locationAttributeKind(item.code, item.unit, item.description) ?? metaKind(item.idDataAttribute);
    if (kind !== null) affected += 1;
    return kind === null ? "show" : precision === "city" && kind !== "other" ? "round" : "drop";
  };
  const city = (value: number | null) => round(value, CITY_DECIMALS);
  const outRecords = records.flatMap((record) => {
    const action = keep(record);
    if (action === "show") return [record];
    if (action !== "round") return [];
    const rounded = city(finiteOrNull(record.rawValue));
    return [{ ...record, rawValue: rounded, formattedValue: rounded === null ? null : String(rounded) }];
  });
  const outSeries = series.flatMap((one) => {
    const action = keep(one);
    if (action === "show") return [one];
    if (action !== "round") return [];
    return [{ ...one, points: one.points.map((point) => ({ ...point, value: city(point.value) })) }];
  });
  return { records: outRecords, series: outSeries, affected, withheld: unknown.size };
}

const LOCATION_NOTE: Readonly<Record<LocationPrecision, string>> = {
  none: "location attribute(s) hidden because VRM_LOCATION_PRECISION is none (the default).",
  city: "location attribute(s) rounded to about 1 km or hidden because VRM_LOCATION_PRECISION is city.",
  exact: ""
};

function emptyNote(instance: number | null): string {
  return instance === null
    ? "VRM returned no values. Most widgets need the device instance: take it from the site's system overview."
    : "VRM returned no values for this device instance and time range.";
}

export function toWidgetDto(raw: WidgetResponse, options: WidgetDtoOptions): WidgetDto {
  const { data, meta = {}, enums = {}, attributeOrder } = raw.records;
  const records: WidgetRecord[] = [];
  const series: WidgetSeries[] = [];
  let skipped = 0;
  let mostIntervals = 0;
  const named = new Set<number>();
  for (const id of orderedIds(data, attributeOrder)) {
    const entry = data[String(id)];
    const graph = GraphEntry.safeParse(entry);
    const value = ValueEntry.safeParse(entry);
    const states = StatesEntry.safeParse(entry);
    if (graph.success) series.push(graphSeries(id, graph.data, meta, options.maxPoints));
    else if (value.success) {
      if (typeof value.data.dataAttributeName === "string") named.add(id);
      records.push(valueRecord(id, value.data, meta, options.asOfMs));
    } else if (states.success) {
      mostIntervals = Math.max(mostIntervals, Object.keys(states.data).length);
      records.push(...stateRecords(id, states.data, meta, enums, options.maxIntervals));
    } else skipped += 1;
  }

  const shown = applyLocationPolicy(
    records,
    series,
    options.locationPrecision,
    (id) => locationAttributeKind(meta[id]?.code, meta[id]?.formatWithUnit, meta[id]?.description),
    (id) => meta[id] !== undefined || named.has(id)
  );
  const notes: string[] = [];
  if (shown.records.length === 0 && shown.series.length === 0) notes.push(emptyNote(options.instance));
  if (shown.affected > 0) notes.push(`${shown.affected} ${LOCATION_NOTE[options.locationPrecision]}`);
  if (shown.withheld > 0) {
    notes.push(
      `${shown.withheld} attribute(s) without VRM metadata withheld: they could be location data, which needs VRM_LOCATION_PRECISION=exact.`
    );
  }
  const cut = mostIntervals > options.maxIntervals;
  if (cut) {
    notes.push(
      `Kept the latest ${options.maxIntervals} of up to ${mostIntervals} state intervals per attribute; narrow start/end or raise maxPoints for more.`
    );
  }
  if (skipped > 0) notes.push(`${skipped} attribute(s) had a shape this server does not read; use includeRaw=true.`);

  let rawOut: Record<string, unknown> | null = null;
  // Raw VRM payloads can carry coordinates anywhere, so they are only ever returned at exact
  // precision (checkWidgetArgs refuses includeRaw otherwise; this is the second line of defence).
  if (options.includeRaw && options.locationPrecision === "exact") {
    const bytes = utf8Bytes(raw.records);
    const allowance = Math.floor(options.maxOutputBytes / 2);
    if (bytes <= allowance) rawOut = raw.records;
    else notes.push(`raw omitted: ${bytes} bytes is over half the ${options.maxOutputBytes} byte output budget.`);
  }

  return {
    idSite: options.idSite,
    timeZone: "UTC",
    widget: options.widget,
    instance: options.instance,
    records: shown.records,
    series: shown.series,
    downsampled: cut || shown.series.some((one) => one.points.length < one.pointsTotal),
    note: notes.length === 0 ? null : notes.join(" "),
    raw: rawOut
  };
}

export interface WidgetArgs {
  readonly widget: WidgetName;
  readonly start?: number | undefined;
  readonly end?: number | undefined;
  readonly attributeCodes?: readonly string[] | undefined;
  readonly includeRaw?: boolean | undefined;
  readonly locationPrecision: LocationPrecision;
}

/** Cross-field rules zod cannot express in a portable JSON Schema. Throws VrmError(bad_request). */
export function checkWidgetArgs(args: WidgetArgs): void {
  const fail = (why: string) => new VrmError("bad_request", { what: "Invalid vrm_get_widget arguments", why });
  if (args.widget === "Graph" && args.attributeCodes === undefined) {
    throw fail('widget Graph needs attributeCodes (for example ["SOC", "V"])');
  }
  if (args.widget !== "Graph" && args.attributeCodes !== undefined) {
    throw fail(`attributeCodes only applies to widget Graph, not ${args.widget}`);
  }
  if (args.locationPrecision !== "exact") {
    const located = (args.attributeCodes ?? []).filter((code) => isLocationAttribute(code));
    if (located.length > 0) {
      throw fail(
        `attributeCodes ${located.join(", ")} are location data; VRM_LOCATION_PRECISION is ${args.locationPrecision}, use vrm_get_site_location instead`
      );
    }
    if (args.includeRaw === true) {
      throw fail(
        `includeRaw needs VRM_LOCATION_PRECISION=exact (it is ${args.locationPrecision}): raw VRM payloads can contain GPS coordinates`
      );
    }
  }
  if ((args.start ?? Number.NEGATIVE_INFINITY) >= (args.end ?? Number.POSITIVE_INFINITY)) {
    throw fail("start must be before end");
  }
}
