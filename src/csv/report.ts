/**
 * Reads the CSV files of the VRM Reports API (GET /download) into a typed table.
 *
 * Layout, as served live on 2026-12-07 (test/fixtures/reports/download-*.json):
 *
 *   type=kwh (2 header rows)          type=log (3 header rows)
 *   timestamp,Solar Yield (delta),..  timestamp,Gateway [0],Gateway [0],...      <- group (device)
 *   Africa/Casablanca (+00:00),kWh,.. Africa/Casablanca (+00:00),VRM Log ...   <- names
 *   2026-12-04 17:45:00,,0.07,...     ,s,,,W,...                               <- units
 *                                     2026-12-05 17:25:48,1,Not active,...
 *
 * Rules
 * - Column 0 holds the local wall time of each row. Header rows are every row before the first
 *   row whose column 0 looks like "YYYY-MM-DD HH:MM[:SS]" (at most MAX_HEADER_ROWS).
 * - The time zone is read from the header cell in column 0 that looks like "Zone/Name (+HH:MM)".
 *   Rows are converted to UTC with (timeBasis):
 *   "zone": the IANA zone, DST-correct, when the runtime knows it and it agrees with the written
 *     offset at the first row (or no offset is written). A wall time that occurs twice (clocks go
 *     back) is the first pass, unless that is not later than the row before: then the second;
 *   "offset": the written offset, when there is no usable zone or the two disagree. VRM formats
 *     the file with its own zone rules: on 2026-12-07 it labelled Africa/Casablanca "+00:00" and
 *     wrote UTC wall times, while tzdata before 2026 says +01:00, so the written offset wins;
 *   "utc": no zone label at all.
 * - The last header row holds units when it has at least two header rows and every non-empty
 *   cell is short and has no spaces (kWh, W, %, hPa, m3). The row above the names, if any, is the
 *   group (device and instance).
 * - Cells: blank is null; a number is a number; anything else stays text. With a ";" or tab
 *   delimiter a decimal comma ("12,5") is accepted; with "," it never is ("1,234" stays text).
 * - Every row has exactly one value per column: short rows are padded with null, long rows are
 *   cut, and both are counted in `raggedRows`.
 *
 * Pure and runtime-agnostic. Never throws: problems come back as CsvError.
 */
import { HOUR_MS, isValidTimeZone, offsetMinutes } from "../time.js";
import { detectDelimiter, readCsv } from "./csv.js";
import type { CsvResult, Delimiter } from "./csv.js";

export const MAX_HEADER_ROWS = 4;
const MAX_UNIT_LENGTH = 8;
const MINUTE_MS = 60_000;

export type Cell = number | string | null;

export type TimeBasis = "zone" | "offset" | "utc";

export interface ReportColumn {
  /** Position in each row's values (0-based; the time column is not counted). */
  readonly index: number;
  /** Device or group the column belongs to (log reports), or null. */
  readonly group: string | null;
  readonly name: string;
  readonly unit: string | null;
}

export interface ReportRow {
  /** The time cell exactly as written in the file (site-local wall time). */
  readonly local: string;
  /** The instant in epoch ms, or null when the time cell could not be read. */
  readonly epochMs: number | null;
  /** The same instant as local ISO 8601 with the offset used, or null. */
  readonly localIso: string | null;
  readonly values: readonly Cell[];
}

export interface ReportTable {
  readonly delimiter: Delimiter;
  /** IANA zone named in the header, when the runtime knows it. */
  readonly timeZone: string | null;
  /** Offset written next to the zone name, in minutes east of UTC, when present. */
  readonly offsetMinutes: number | null;
  /** The zone label as written in the file, e.g. "Africa/Casablanca (+00:00)". */
  readonly timeZoneLabel: string | null;
  readonly timeBasis: TimeBasis;
  readonly headerRows: number;
  readonly columns: readonly ReportColumn[];
  readonly rows: readonly ReportRow[];
  /** Data rows that had fewer or more cells than there are columns. */
  readonly raggedRows: number;
}

const WALL_TIME = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;
const ZONE_LABEL = /^(.*?)\s*\(([+-])(\d{2}):(\d{2})\)$/;

interface Wall {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const wallAsUtc = (wall: Wall): number =>
  Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute, wall.second);

/** Parses "YYYY-MM-DD HH:MM[:SS]" into fields, or undefined when it is not a valid wall time. */
export function parseWallTime(text: string): Wall | undefined {
  const match = WALL_TIME.exec(text.trim());
  if (match === null) return undefined;
  const wall: Wall = {
    year: Number(match[1]),
    month: Number(match[2]),
    day: Number(match[3]),
    hour: Number(match[4]),
    minute: Number(match[5]),
    second: Number(match[6] ?? 0)
  };
  // Date.UTC rolls over (Feb 30 is Mar 2, 24:00 is the next day); minutes and seconds can roll
  // over within the same day, so they are checked on their own.
  const check = new Date(wallAsUtc(wall));
  const valid =
    check.getUTCFullYear() === wall.year &&
    check.getUTCMonth() === wall.month - 1 &&
    check.getUTCDate() === wall.day &&
    wall.minute < 60 &&
    wall.second < 60;
  return valid ? wall : undefined;
}

/**
 * The instant at which a zone's clocks show a wall time. When the wall time occurs twice (clocks
 * go back) the earlier instant wins, unless it is not later than `previous` (the row before, in a
 * file whose rows run forward in time): then the second pass of that hour is meant. When the wall
 * time does not exist (clocks go forward) the offset in force before the change is used, which
 * lands just after the gap.
 */
export function zonedWallTimeToEpochMs(wall: Wall, timeZone: string, previous?: number): number {
  const asUtc = wallAsUtc(wall);
  // Offsets in force well before and well after this wall time. No zone changes twice within a day.
  const before = asUtc - offsetMinutes(asUtc - 15 * HOUR_MS, timeZone) * MINUTE_MS;
  const after = asUtc - offsetMinutes(asUtc + 15 * HOUR_MS, timeZone) * MINUTE_MS;
  const valid = [before, after].filter((instant) => instant + offsetMinutes(instant, timeZone) * MINUTE_MS === asUtc);
  if (valid.length === 0) return before;
  const earlier = Math.min(...valid);
  const later = Math.max(...valid);
  return previous !== undefined && earlier <= previous ? later : earlier;
}

interface ZoneInfo {
  readonly label: string;
  readonly timeZone: string | null;
  readonly offsetMinutes: number | null;
}

/** Reads a header cell such as "Europe/Amsterdam (+01:00)" or "UTC". */
export function parseZoneLabel(cell: string): ZoneInfo | undefined {
  const text = cell.trim();
  const match = ZONE_LABEL.exec(text);
  const name = match === null ? text : (match[1] as string);
  const offset = match === null ? null : (match[2] === "-" ? -1 : 1) * (Number(match[3]) * 60 + Number(match[4]));
  const known = name !== "" && name.includes("/") ? isValidTimeZone(name) : name === "UTC";
  if (!known && offset === null) return undefined;
  return { label: text, timeZone: known ? name : null, offsetMinutes: offset };
}

/** A data cell: null when blank, a number when it is one, otherwise the trimmed text. */
export function parseCell(cell: string, decimalComma: boolean): Cell {
  const text = cell.trim();
  if (text === "") return null;
  const normalised = decimalComma ? text.replace(",", ".") : text;
  if (!/^[-+]?(\d+(\.\d+)?|\.\d+)([eE][-+]?\d+)?$/.test(normalised)) return text;
  const value = Number(normalised);
  return Number.isFinite(value) ? value : text;
}

const isUnitRow = (row: readonly string[]): boolean =>
  row
    .slice(1)
    .map((cell) => cell.trim())
    .every((cell) => cell === "" || (cell.length <= MAX_UNIT_LENGTH && !/\s/.test(cell)));

const orNull = (text: string | undefined): string | null => {
  const trimmed = (text ?? "").trim();
  return trimmed === "" ? null : trimmed;
};

function buildColumns(header: readonly (readonly string[])[], width: number): ReportColumn[] {
  const last = header.length - 1;
  const hasUnits = header.length >= 2 && isUnitRow(header[last] as readonly string[]);
  const nameRow = hasUnits ? last - 1 : last;
  const names = header[nameRow];
  const groups = header[nameRow - 1];
  const units = hasUnits ? header[last] : undefined;
  return Array.from({ length: width }, (_, index) => ({
    index,
    group: orNull(groups?.[index + 1]),
    name: orNull(names?.[index + 1]) ?? `column ${index + 1}`,
    unit: orNull(units?.[index + 1])
  }));
}

/** Parses a Reports API CSV body. See the module comment. */
export function parseReportCsv(text: string): CsvResult<ReportTable> {
  const delimiter = detectDelimiter(text);
  const read = readCsv(text, delimiter);
  if (!read.ok) return read;
  const records = read.value;
  if (records.length === 0) return { ok: false, error: { code: "empty", message: "the report has no rows" } };

  const firstData = records.findIndex((record) => parseWallTime(record[0] as string) !== undefined);
  const headerRows = firstData === -1 ? records.length : firstData;
  if (headerRows > MAX_HEADER_ROWS) {
    return {
      ok: false,
      error: {
        code: "too_many_header_rows",
        message: `found ${headerRows} rows before the first timestamped row; at most ${MAX_HEADER_ROWS} are expected`,
        line: MAX_HEADER_ROWS + 1
      }
    };
  }
  const header = records.slice(0, headerRows);
  const zone = header.map((record) => parseZoneLabel(record[0] as string)).find((info) => info !== undefined);
  // The header decides the width; a file without a header takes it from its widest row.
  const width = Math.max(0, ...(headerRows > 0 ? header : records).map((record) => record.length - 1));
  const decimalComma = delimiter !== ",";

  const firstWall = firstData === -1 ? undefined : parseWallTime(records[firstData]?.[0] as string);
  const basis = timeBasis(zone, firstWall);
  let raggedRows = 0;
  let previous: number | undefined;
  const rows = records.slice(headerRows).map((record): ReportRow => {
    const cells = record.slice(1);
    if (cells.length !== width) raggedRows++;
    const values = Array.from({ length: width }, (_, index) => parseCell(cells[index] ?? "", decimalComma));
    const local = (record[0] as string).trim();
    const wall = parseWallTime(local);
    if (wall === undefined) return { local, epochMs: null, localIso: null, values };
    const epochMs = toEpochMs(wall, basis, zone, previous);
    previous = epochMs;
    return { local, epochMs, localIso: localIso(epochMs, rowOffset(epochMs, basis, zone)), values };
  });

  return {
    ok: true,
    value: {
      delimiter,
      timeZone: zone?.timeZone ?? null,
      offsetMinutes: zone?.offsetMinutes ?? null,
      timeZoneLabel: zone?.label ?? null,
      timeBasis: basis,
      headerRows,
      columns: buildColumns(header, width),
      rows,
      raggedRows
    }
  };
}

/** Chooses how row times become instants. See the module comment. */
export function timeBasis(zone: ZoneInfo | undefined, firstWall: Wall | undefined): TimeBasis {
  if (zone === undefined) return "utc";
  if (zone.timeZone === null) return "offset";
  if (zone.offsetMinutes === null || firstWall === undefined) return "zone";
  const instant = zonedWallTimeToEpochMs(firstWall, zone.timeZone);
  return offsetMinutes(instant, zone.timeZone) === zone.offsetMinutes ? "zone" : "offset";
}

function toEpochMs(wall: Wall, basis: TimeBasis, zone: ZoneInfo | undefined, previous?: number): number {
  if (basis === "zone") return zonedWallTimeToEpochMs(wall, (zone as ZoneInfo).timeZone as string, previous);
  return wallAsUtc(wall) - rowOffset(0, basis, zone) * MINUTE_MS;
}

/** Offset in minutes used for a row: the zone's at that instant, the written one, or 0. */
function rowOffset(epochMs: number, basis: TimeBasis, zone: ZoneInfo | undefined): number {
  if (basis === "zone") return offsetMinutes(epochMs, (zone as ZoneInfo).timeZone as string);
  return basis === "offset" ? ((zone as ZoneInfo).offsetMinutes as number) : 0;
}

const pad = (value: number): string => String(value).padStart(2, "0");

/** Local ISO 8601 with offset, second precision: 2026-12-04T17:45:00+00:00. */
export function localIso(epochMs: number, offset: number): string {
  const wall = new Date(epochMs + offset * MINUTE_MS).toISOString().slice(0, 19);
  const sign = offset < 0 ? "-" : "+";
  const abs = Math.abs(offset);
  return `${wall}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}
