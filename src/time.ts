/**
 * Site-local time handling with Intl only (no date library).
 *
 * VRM sites carry an IANA timezone. "Today" for a site in Sydney is not "today" in UTC, so
 * presets resolve against the site's zone. Day boundaries follow the zone's rules, including
 * 30-minute DST shifts (Australia/Lord_Howe), 45-minute offsets (Pacific/Chatham) and DST
 * transitions at midnight (America/Santiago), where 00:00 can be skipped or repeated.
 *
 * Rules
 * - A local day starts at the earliest instant whose local wall time is 00:00 on that date.
 *   If 00:00 does not exist (spring-forward at midnight), it starts at the transition instant,
 *   which is the first instant of that date.
 * - Presets end at `now` when the period is still running (today, last7d, thisMonth).
 * - Every timestamp a tool returns is one local ISO 8601 string with the UTC offset of the zone
 *   the result names in `timeZone` (localIsoOrNull, formatLocalIso). Compare them as instants.
 *
 * Runtime-agnostic: no Node imports.
 */

export const PRESETS = ["today", "yesterday", "last7d", "thisMonth", "lastMonth"] as const;
export type Preset = (typeof PRESETS)[number];

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Epoch values at or above this are milliseconds (1e11 s is the year 5138; 1e11 ms is 1973). */
export const MS_THRESHOLD = 1e11;

/** Plausible range for VRM data: 2000-01-01 to 2100-01-01 UTC. */
export const PLAUSIBLE_MS = { min: Date.UTC(2000, 0, 1), max: Date.UTC(2100, 0, 1) } as const;

export interface LocalDate {
  readonly year: number;
  readonly month: number; // 1-12
  readonly day: number; // 1-31
}

interface WallClock extends LocalDate {
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

/**
 * Zone caches, bounded (release review 2, WS3 F6). Intl accepts any letter case ("eUrOpE/pArIs"),
 * so a cache keyed by the raw name let a caller grow memory without limit through case variants.
 * Formatters are keyed by the canonical name Intl resolves, and both tables keep at most
 * MAX_CACHED_ZONES entries, least recently used first out.
 */
export const MAX_CACHED_ZONES = 128;
/** Canonical zone name -> formatter. */
const formatters = new Map<string, Intl.DateTimeFormat>();
/** Zone name as given -> canonical name. */
const canonicalNames = new Map<string, string>();

/** The cached value for key, marked most recently used (Map order is insertion order). */
function recall<V>(table: Map<string, V>, key: string): V | undefined {
  const value = table.get(key);
  if (value !== undefined) {
    table.delete(key);
    table.set(key, value);
  }
  return value;
}

function remember<V>(table: Map<string, V>, key: string, value: V): void {
  table.set(key, value);
  if (table.size > MAX_CACHED_ZONES) table.delete(table.keys().next().value as string);
}

const build = (timeZone: string): Intl.DateTimeFormat =>
  new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });

/** The canonical IANA name of a zone ("europe/paris" -> "Europe/Paris"), or null when unknown. */
export function canonicalTimeZone(timeZone: string): string | null {
  const known = recall(canonicalNames, timeZone);
  if (known !== undefined) return known;
  let probe: Intl.DateTimeFormat;
  try {
    probe = build(timeZone);
  } catch {
    return null;
  }
  const canonical = probe.resolvedOptions().timeZone;
  remember(canonicalNames, timeZone, canonical);
  // The probe formats exactly as a formatter built from the canonical name would.
  if (recall(formatters, canonical) === undefined) remember(formatters, canonical, probe);
  return canonical;
}

/** The keys of the two zone caches, least recently used first (tests: caps and eviction order). */
export function zoneCacheKeys(): { readonly formatters: string[]; readonly names: string[] } {
  return { formatters: [...formatters.keys()], names: [...canonicalNames.keys()] };
}

function formatter(timeZone: string): Intl.DateTimeFormat {
  const canonical = canonicalTimeZone(timeZone);
  if (canonical === null) throw new RangeError(`Invalid time zone: ${timeZone}`);
  let found = recall(formatters, canonical);
  if (found === undefined) {
    found = build(canonical);
    remember(formatters, canonical, found);
  }
  return found;
}

/** True when the runtime knows this IANA zone name. */
export function isValidTimeZone(timeZone: string): boolean {
  return canonicalTimeZone(timeZone) !== null;
}

function wallClock(epochMs: number, timeZone: string): WallClock {
  const parts = formatter(timeZone).formatToParts(new Date(epochMs));
  const field = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((part) => part.type === type)?.value);
  return {
    year: field("year"),
    month: field("month"),
    day: field("day"),
    hour: field("hour"),
    minute: field("minute"),
    second: field("second")
  };
}

/** Wall-clock fields read as if they were UTC, in ms. Sub-second precision is carried separately. */
function wallAsUtcMs(wall: WallClock): number {
  return Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);
}

/** The zone's UTC offset at an instant, in minutes (Paris summer = 120, Chatham winter = 765). */
export function offsetMinutes(epochMs: number, timeZone: string): number {
  const wholeSecond = Math.floor(epochMs / 1000) * 1000;
  return Math.round((wallAsUtcMs(wallClock(wholeSecond, timeZone)) - wholeSecond) / MINUTE_MS);
}

/** The local calendar date of an instant in a zone. */
export function localDate(epochMs: number, timeZone: string): LocalDate {
  const { year, month, day } = wallClock(epochMs, timeZone);
  return { year, month, day };
}

/** Adds days to a calendar date (calendar arithmetic, no zone involved). */
export function addDays(date: LocalDate, days: number): LocalDate {
  const shifted = new Date(Date.UTC(date.year, date.month - 1, date.day + days));
  return { year: shifted.getUTCFullYear(), month: shifted.getUTCMonth() + 1, day: shifted.getUTCDate() };
}

/** The first instant of a local calendar date in a zone. See the module comment for gaps and overlaps. */
export function startOfLocalDay(date: LocalDate, timeZone: string): number {
  const wall = Date.UTC(date.year, date.month - 1, date.day);
  // Offsets in force well before and well after this wall time. No zone moves twice within a day.
  const before = offsetMinutes(wall - 15 * HOUR_MS, timeZone) * MINUTE_MS;
  const after = offsetMinutes(wall + 15 * HOUR_MS, timeZone) * MINUTE_MS;
  const valid = [wall - before, wall - after].filter((instant) => wallAsUtcMs(wallClock(instant, timeZone)) === wall);
  // Midnight exists (once, or twice when clocks fall back): take the earliest. Otherwise midnight
  // fell into a spring-forward gap and the day starts at the transition, which is `wall - before`.
  return valid.length > 0 ? Math.min(...valid) : wall - before;
}

export interface TimeRange {
  readonly preset: Preset;
  readonly timeZone: string;
  /** Inclusive start, epoch ms. */
  readonly startMs: number;
  /** Exclusive end, epoch ms. */
  readonly endMs: number;
}

/** Resolves a preset to a [start, end) range in the site's zone. */
export function resolvePreset(preset: Preset, timeZone: string, nowMs: number): TimeRange {
  const today = localDate(nowMs, timeZone);
  const firstOfMonth: LocalDate = { year: today.year, month: today.month, day: 1 };
  const start = (date: LocalDate) => startOfLocalDay(date, timeZone);
  const range = (startMs: number, endMs: number): TimeRange => ({ preset, timeZone, startMs, endMs });
  switch (preset) {
    case "today":
      return range(start(today), nowMs);
    case "yesterday":
      return range(start(addDays(today, -1)), start(today));
    case "last7d":
      return range(start(addDays(today, -6)), nowMs);
    case "thisMonth":
      return range(start(firstOfMonth), nowMs);
    case "lastMonth": {
      const previous = new Date(Date.UTC(today.year, today.month - 2, 1));
      return range(
        start({ year: previous.getUTCFullYear(), month: previous.getUTCMonth() + 1, day: 1 }),
        start(firstOfMonth)
      );
    }
  }
}

const pad = (value: number, width = 2): string => String(Math.abs(value)).padStart(width, "0");

function formatOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  return `${sign}${pad(Math.trunc(minutes / 60))}:${pad(minutes % 60)}`;
}

/** Local ISO 8601 with offset, e.g. 2026-03-29T03:00:00+02:00 (second precision). */
export function formatLocalIso(epochMs: number, timeZone: string): string {
  const wall = wallClock(epochMs, timeZone);
  const offset = offsetMinutes(epochMs, timeZone);
  return `${pad(wall.year, 4)}-${pad(wall.month)}-${pad(wall.day)}T${pad(wall.hour)}:${pad(wall.minute)}:${pad(wall.second)}${formatOffset(offset)}`;
}

/** Guesses whether an epoch number is in seconds or milliseconds. */
export function detectEpochUnit(value: number): "s" | "ms" {
  return Math.abs(value) >= MS_THRESHOLD ? "ms" : "s";
}

/** Converts an epoch number of either unit to ms. */
export function toEpochMs(value: number): number {
  return detectEpochUnit(value) === "ms" ? value : value * 1000;
}

/** Converts an epoch number of either unit to whole seconds (what VRM query params expect). */
export function toEpochSeconds(value: number): number {
  return Math.floor(toEpochMs(value) / 1000);
}

/** True when an epoch-ms value falls in the range VRM data can have (2000 to 2100). */
export function isPlausibleEpochMs(value: number): boolean {
  return Number.isFinite(value) && value >= PLAUSIBLE_MS.min && value < PLAUSIBLE_MS.max;
}

/** The zone VRM named, or UTC when it is missing or not a known IANA zone. */
export function zoneOrUtc(timeZone: string | null | undefined): string {
  return typeof timeZone === "string" && isValidTimeZone(timeZone) ? timeZone : "UTC";
}

/**
 * A VRM time value as epoch ms. VRM sends seconds (sometimes as a digit string), but a value in
 * milliseconds is detected (toEpochMs). Absent values, garbage and anything outside 2000..2100
 * are "no time" (null), never a made-up date.
 */
export function epochMsOrNull(value: number | string | boolean | null | undefined): number | null {
  const number =
    typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  const ms = toEpochMs(number);
  return isPlausibleEpochMs(ms) ? ms : null;
}

/**
 * The one timestamp format every tool returns (ADR-006): local ISO 8601 with the UTC offset of
 * `timeZone`, second precision, e.g. 2026-12-07T13:00:00+01:00. The result names the zone once
 * in a `timeZone` field. Null when the value is no plausible time (see epochMsOrNull).
 */
export function localIsoOrNull(value: number | string | boolean | null | undefined, timeZone: string): string | null {
  const ms = epochMsOrNull(value);
  return ms === null ? null : formatLocalIso(ms, timeZone);
}

export { DAY_MS, HOUR_MS };
