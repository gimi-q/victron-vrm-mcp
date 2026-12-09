/**
 * reports domain DTOs: the Reports API download (CSV parsed into a typed table, spreadsheets as
 * embedded resources), the production report and the alarms report.
 *
 * Owner: B1-B.
 */
import * as z from "zod";
import { localIsoOrNull } from "../time.js";
import { parseReportCsv } from "../csv/report.js";
import { withAttachments } from "../registry-attachments.js";
import { finiteOrNull, round } from "../units.js";
import { VrmError } from "../vrm/errors.js";
import { MAX_REPORT_DAYS, MIME_TYPES } from "../vrm/endpoints/reports.js";
import { cityRound, locationAction, locationAttributeKind } from "./location.js";
import { maskEmail, maskName } from "./pii.js";
import { assertMaxSpan, RangeDto } from "./stats.js";
import type { ResolvedRange } from "./stats.js";
import type { Cell, ReportColumn, ReportTable } from "../csv/report.js";
import type { LocationAction, LocationPrecision } from "./location.js";
import type { WithAttachments } from "../registry-attachments.js";
import type {
  AlarmsReportResponse,
  DownloadFormat,
  DownloadResult,
  DownloadType,
  ProductionRecord,
  ProductionReportResponse
} from "../vrm/endpoints/reports.js";

const DAY_MS = 86_400_000;
const DECIMALS = 3;

/** Throws bad_request before the call when a range is over the Reports API's 365-day limit. */
export function assertReportSpan(range: ResolvedRange): void {
  assertMaxSpan(range, MAX_REPORT_DAYS * DAY_MS, `the VRM Reports API allows at most ${MAX_REPORT_DAYS} days`);
}

// ---------------------------------------------------------------------------------------------
// GET /download
// ---------------------------------------------------------------------------------------------

const CellDto = z.union([z.number(), z.string(), z.null()]);

export const TableDto = z.object({
  timeZone: z.string().nullable(),
  timeZoneLabel: z.string().nullable().describe("e.g. Europe/Paris (+01:00)"),
  timeBasis: z.enum(["zone", "offset", "utc"]).describe("Row times read via IANA zone, offset or UTC"),
  columns: z
    .array(z.object({ index: z.int(), group: z.string().nullable(), name: z.string(), unit: z.string().nullable() }))
    .describe("group: device and instance, e.g. Battery Monitor [288]"),
  totalRows: z.int(),
  rowsReturned: z.int(),
  truncated: z.boolean(),
  raggedRows: z.int().describe("Rows padded or cut to the column count"),
  summary: z
    .array(
      z.object({
        index: z.int(),
        count: z.int(),
        min: z.number().nullable(),
        max: z.number().nullable(),
        mean: z.number().nullable(),
        last: CellDto
      })
    )
    .describe("Per column over all rows; count and last skip blanks"),
  rows: z.array(z.object({ ts: z.string(), values: z.array(CellDto) })).describe("Values follow columns")
});
export type TableDto = z.infer<typeof TableDto>;

export const DownloadDto = z.object({
  idSite: z.int(),
  type: z.string(),
  format: z.string(),
  status: z.enum(["ready", "emailed"]),
  message: z.string().nullable(),
  range: RangeDto,
  file: z.object({ fileName: z.string(), mimeType: z.string(), sizeBytes: z.int(), uri: z.string() }).nullable(),
  table: TableDto.nullable().describe("csv only")
});
export type DownloadDto = z.infer<typeof DownloadDto>;

export interface DownloadContext {
  readonly idSite: number;
  readonly type: DownloadType;
  readonly format: DownloadFormat;
  readonly range: RangeDto;
  readonly detail: "summary" | "full";
  /** Case-insensitive substrings matched against "group name"; all columns when undefined. */
  readonly columns?: readonly string[] | undefined;
  readonly maxRows: number;
  /** VRM_LOCATION_PRECISION: log reports carry GPS columns. */
  readonly precision: LocationPrecision;
}

export const EMAILED_NOTE =
  "Nothing is returned here: VRM builds this report offline and emails it to the owner of the VRM account. Calling again for the same range asks VRM for another email.";

const dateOf = (ts: string) => ts.slice(0, 10);

/** Keeps the columns whose "group name" contains any of the filters (case-insensitive). */
export function selectColumns(table: ReportTable, filters: readonly string[] | undefined): number[] {
  const all = table.columns.map((column) => column.index);
  if (filters === undefined) return all;
  const needles = filters.map((filter) => filter.toLowerCase());
  return all.filter((index) => {
    const column = table.columns[index] as ReportTable["columns"][number];
    const label = `${column.group ?? ""} ${column.name}`.toLowerCase();
    return needles.some((needle) => label.includes(needle));
  });
}

export function summarise(values: readonly Cell[]): Omit<TableDto["summary"][number], "index"> {
  const present = values.filter((value) => value !== null);
  const numbers = present.filter((value) => typeof value === "number");
  const stat = (value: number) => (numbers.length === 0 ? null : round(value, DECIMALS));
  return {
    count: present.length,
    min: stat(Math.min(...numbers)),
    max: stat(Math.max(...numbers)),
    mean: stat(numbers.reduce((sum, value) => sum + value, 0) / numbers.length),
    last: present.at(-1) ?? null
  };
}

/**
 * What VRM_LOCATION_PRECISION does to one CSV column (release review 2, WS1 C1). A log report has
 * a column per logged device value, GPS included: the shared classifier reads the column name as
 * a code, the unit as a format and "group name" as a description, so "GPS [1] Latitude" rounds or
 * drops and "GPS [1] Speed" (or any other GPS reading) is always dropped below exact.
 */
export function columnAction(column: ReportColumn, precision: LocationPrecision): LocationAction {
  return locationAction(
    locationAttributeKind(column.name, column.unit, `${column.group ?? ""} ${column.name}`),
    precision
  );
}

/** A cell of a column under its action: rounded coordinates stay numbers, anything else is withheld. */
function reduceCell(value: Cell, action: LocationAction): Cell {
  if (action !== "round") return value;
  return typeof value === "number" ? cityRound(value) : null;
}

/** summarise, with every statistic of a rounded column cut back to city precision (a mean adds digits). */
function summariseColumn(values: readonly Cell[], action: LocationAction): Omit<TableDto["summary"][number], "index"> {
  const summary = summarise(values);
  if (action !== "round") return summary;
  return { ...summary, min: cityRound(summary.min), max: cityRound(summary.max), mean: cityRound(summary.mean) };
}

/** The selected columns that VRM_LOCATION_PRECISION withholds entirely. */
export function withheldColumns(table: ReportTable, context: Pick<DownloadContext, "columns" | "precision">): number {
  return selectColumns(table, context.columns).filter(
    (index) => columnAction(table.columns[index] as ReportColumn, context.precision) === "drop"
  ).length;
}

export function toTableDto(
  table: ReportTable,
  context: Pick<DownloadContext, "detail" | "columns" | "maxRows" | "precision">
): TableDto {
  const actions = table.columns.map((column) => columnAction(column, context.precision));
  const keep = selectColumns(table, context.columns).filter((index) => actions[index] !== "drop");
  const cell = (values: readonly Cell[], index: number) =>
    reduceCell(values[index] as Cell, actions[index] as LocationAction);
  const rows = context.detail === "full" ? table.rows.slice(0, context.maxRows) : [];
  return {
    timeZone: table.timeZone,
    timeZoneLabel: table.timeZoneLabel,
    timeBasis: table.timeBasis,
    columns: keep.map((index, position) => ({
      ...(table.columns[index] as ReportColumn),
      index: position
    })),
    totalRows: table.rows.length,
    rowsReturned: rows.length,
    truncated: rows.length < table.rows.length && context.detail === "full",
    raggedRows: table.raggedRows,
    summary: keep.map((index, position) => ({
      index: position,
      ...summariseColumn(
        table.rows.map((row) => cell(row.values, index)),
        actions[index] as LocationAction
      )
    })),
    rows: rows.map((row) => ({
      // The row's own time with the CSV's offset; VRM's text when it cannot be read as a time.
      ts: row.localIso ?? row.local,
      values: keep.map((index) => cell(row.values, index))
    }))
  };
}

/** Says what VRM_LOCATION_PRECISION held back from a CSV table, or null when nothing was. */
export function locationNote(withheld: number, precision: LocationPrecision): string | null {
  return withheld === 0
    ? null
    : `${withheld} location column(s) withheld: VRM_LOCATION_PRECISION is ${precision}. Latitude and longitude are shown rounded at city, as sent at exact.`;
}

/**
 * Refuses a log report as a spreadsheet below exact precision: its GPS columns would pass through
 * unfiltered, since the file is returned as VRM built it. Throws VrmError(bad_request) before any
 * request.
 */
export function assertLogFormat(type: DownloadType, format: DownloadFormat, precision: LocationPrecision): void {
  if (type !== "log" || format === "csv" || precision === "exact") return;
  throw new VrmError("bad_request", {
    what: "Invalid vrm_download_report arguments",
    why: `a type=log ${format} file can hold GPS columns this server cannot filter; VRM_LOCATION_PRECISION is ${precision}`,
    hint: "Use format=csv: its GPS columns follow VRM_LOCATION_PRECISION. The operator can allow log spreadsheets with VRM_LOCATION_PRECISION=exact."
  });
}

/** Stable, credential-free uri of a report file: vrm-report://<idSite>/<fileName>. */
export const reportUri = (idSite: number, fileName: string): string => `vrm-report://${idSite}/${fileName}`;

/**
 * The tool result: the DTO, plus the spreadsheet as an embedded resource for xlsx/xls. The DTO
 * names the file (fileName, mimeType, sizeBytes, uri); the bytes travel only in the resource.
 */
export function toDownloadResult(
  result: DownloadResult,
  context: DownloadContext
): DownloadDto | WithAttachments<DownloadDto> {
  const base = {
    idSite: context.idSite,
    type: context.type,
    format: context.format,
    range: context.range
  };
  if (result.kind === "emailed") {
    return { ...base, status: "emailed", message: `${result.message} ${EMAILED_NOTE}`, file: null, table: null };
  }
  if (context.format !== "csv") {
    const fileName = `vrm-${context.idSite}-${context.type}-${dateOf(context.range.start)}-${dateOf(context.range.end)}.${context.format}`;
    const file = {
      fileName,
      mimeType: MIME_TYPES[context.format],
      sizeBytes: result.bytes.byteLength,
      uri: reportUri(context.idSite, fileName)
    };
    return withAttachments<DownloadDto>({ ...base, status: "ready", message: null, file, table: null }, [
      { uri: file.uri, mimeType: file.mimeType, bytes: result.bytes }
    ]);
  }
  const parsed = parseReportCsv(new TextDecoder().decode(result.bytes));
  if (!parsed.ok) {
    throw new VrmError("invalid_response", {
      route: "reports.download",
      why: `the CSV report could not be read: ${parsed.error.message}`
    });
  }
  const table = toTableDto(parsed.value, context);
  const message = locationNote(withheldColumns(parsed.value, context), context.precision);
  return { ...base, status: "ready", message, file: null, table };
}

// ---------------------------------------------------------------------------------------------
// POST /production-report
// ---------------------------------------------------------------------------------------------

const nullableNumber = z.number().nullable();

export const ProductionSiteDto = z.object({
  idSite: z.int(),
  name: z.string().nullable(),
  solarYieldKwh: nullableNumber,
  gridYieldKwh: nullableNumber,
  generatorYieldKwh: nullableNumber,
  totalYieldKwh: nullableNumber,
  solarConsumptionKwh: nullableNumber,
  gridConsumptionKwh: nullableNumber,
  generatorConsumptionKwh: nullableNumber,
  batteryConsumptionKwh: nullableNumber,
  totalConsumptionKwh: nullableNumber,
  batteryChargeKwh: nullableNumber,
  batteryDischargeKwh: nullableNumber,
  gensetRunHours: nullableNumber,
  gensetRunHoursEstimated: z.boolean().nullable(),
  runHours: nullableNumber,
  lastSeen: z.string().nullable(),
  firmwareVersion: z.string().nullable()
});
export type ProductionSiteDto = z.infer<typeof ProductionSiteDto>;

export const ProductionReportDto = z.object({
  range: RangeDto,
  sites: z.array(ProductionSiteDto)
});
export type ProductionReportDto = z.infer<typeof ProductionReportDto>;

const n = (value: unknown) => round(finiteOrNull(value), DECIMALS);

export function toProductionSite(record: ProductionRecord, timeZone: string): ProductionSiteDto {
  return {
    idSite: record.siteId,
    name: record.siteName ?? null,
    solarYieldKwh: n(record.solarYield),
    gridYieldKwh: n(record.gridYield),
    generatorYieldKwh: n(record.generatorYield),
    totalYieldKwh: n(record.totalYield),
    solarConsumptionKwh: n(record.solarConsumption),
    gridConsumptionKwh: n(record.gridConsumption),
    generatorConsumptionKwh: n(record.generatorConsumption),
    batteryConsumptionKwh: n(record.batteryConsumption),
    totalConsumptionKwh: n(record.totalConsumption),
    batteryChargeKwh: n(record.batteryCharge),
    batteryDischargeKwh: n(record.batteryDischarge),
    gensetRunHours: n(record.gensetRunHours),
    gensetRunHoursEstimated: record.gensetRunHoursFallback ?? null,
    runHours: n(record.runHours),
    lastSeen: localIsoOrNull(finiteOrNull(record.lastSeen), timeZone),
    firmwareVersion: record.firmwareVersion ?? null
  };
}

export function toProductionReportDto(raw: ProductionReportResponse, range: RangeDto): ProductionReportDto {
  return { range, sites: raw.data.map((record) => toProductionSite(record, range.timeZone)) };
}

// ---------------------------------------------------------------------------------------------
// POST /alarms-report
// ---------------------------------------------------------------------------------------------

/** Field and size caps for alarm rows, whose fields the spec leaves open. */
export const ALARM_FIELD_LIMIT = 40;
export const ALARM_TEXT_LIMIT = 500;

const ScalarDto = z.union([z.string(), z.number(), z.boolean(), z.null()]);

export const AlarmsReportDto = z.object({
  range: RangeDto,
  page: z.int(),
  pageSize: z.int(),
  count: z.int(),
  hasMore: z.boolean(),
  alarms: z.array(z.record(z.string(), ScalarDto)).describe("Rows as VRM sends them")
});
export type AlarmsReportDto = z.infer<typeof AlarmsReportDto>;

type Scalar = z.infer<typeof ScalarDto>;

/** How an alarm row is reduced for the configuration (VRM_LOCATION_PRECISION, VRM_EXPOSE_PII). */
export interface AlarmRowPolicy {
  readonly precision: LocationPrecision;
  readonly exposePii: boolean;
}

/** Words of a field name: "acknowledgedBy" and "acknowledged_by" are both ["acknowledged", "by"]. */
export const keyWords = (key: string): string[] =>
  key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== "");

/**
 * Below exact, a field name containing any of these anywhere (any casing, digits or compounds:
 * GPSLatitude, lat1, latlng) is a position. The row schema is open, so this fails closed.
 */
const LOCATION_PARTS = ["lat", "lng", "lon", "gps", "coord", "position", "location", "geo", "address"];
/** Common words that contain a LOCATION_PARTS entry without naming a position; removed before matching. */
const LOCATION_SAFE =
  /translat|isolat|insulat|ventilat|relat|escalat|regulat|calculat|accumulat|simulat|emulat|populat|violat|modulat|oscillat|latest|later|latenc|latch|plat|flat|longest|along|belong|prolong|allocation|composition|disposition/g;

/** A field name with the given safe words removed, so "isolationLat" still reads as "lat". */
const withoutSafeWords = (key: string, safe: RegExp): string => key.toLowerCase().replace(safe, " ");

/** True when a field of an alarm row names a position (latitude, GPSLatitude, lat1, siteLocation, lt...). */
export function isLocationKey(key: string): boolean {
  const lower = withoutSafeWords(key, LOCATION_SAFE);
  return (
    LOCATION_PARTS.some((part) => lower.includes(part)) ||
    keyWords(key).some((word) => locationAttributeKind(word) !== null)
  );
}

const CODE_KEYS = new Set(["code", "attributecode"]);
const isCodeKey = (key: string): boolean => CODE_KEYS.has(key.toLowerCase().replace(/[^a-z]/g, ""));

/** True when an object is a location attribute by its `code`/`attributeCode` ({ code: "lt", value: 51.5 }). */
export function hasLocationCode(value: object): boolean {
  return Object.entries(value).some(
    ([key, code]) => isCodeKey(key) && typeof code === "string" && locationAttributeKind(code) !== null
  );
}

/** A field name containing any of these is a person field; "mail" makes it an email field. */
const PERSON_PARTS = [
  "name",
  "user",
  "by",
  "acknowledg",
  "technician",
  "installer",
  "operator",
  "author",
  "contact",
  "owner",
  "person",
  "assignee",
  "recipient"
];
/** Common words that contain a PERSON_PARTS entry without naming a person. */
const PERSON_SAFE = /standby|bypass|byte|nearby|authoriz|contactor/g;
/** Last words that make a field a time or count about a person (acknowledgedAt), not the person. */
const NOT_PERSON_LAST = new Set(["at", "time", "date", "timestamp", "count"]);
/** Parent fields whose nested "name" names a thing (site, device, alarm), not a person. */
const THING_WORDS = new Set(["site", "installation", "device", "product", "alarm", "rule", "tag", "group", "team"]);

/** True for "name" and a thing's name (siteName, device_name): the field names a thing, not a person. */
function isThingName(key: string): boolean {
  const words = keyWords(key);
  const [first, last] = [words[0] ?? "", words.at(-1) ?? ""];
  if (words.length === 1) return first === "name" || THING_WORDS.has(first.replace(/name$/, ""));
  return words.length === 2 && last === "name" && THING_WORDS.has(first);
}

/** "email" for email, userEmail...; "person" for acknowledgedBy, ackName, user, technician...; else null. */
export function personKind(key: string): "email" | "person" | null {
  if (isThingName(key) || NOT_PERSON_LAST.has(keyWords(key).at(-1) ?? "")) return null;
  const lower = withoutSafeWords(key, PERSON_SAFE);
  if (lower.includes("mail")) return "email";
  return PERSON_PARTS.some((part) => lower.includes(part)) ? "person" : null;
}

type FieldKind = ReturnType<typeof personKind>;

/**
 * The kind of a nested field: its own name first, then what its parent was. A nested bare "name"
 * counts as a person unless its parent names a thing ({ ack: { name } } is masked, { device: { name } }
 * is not); the top level keeps "name" as the alarm's.
 */
function nestedKind(key: string, parentKey: string, inherited: FieldKind): FieldKind {
  const own = personKind(key);
  if (own !== null) return own;
  if (inherited !== null) return inherited;
  const thing = keyWords(parentKey).some((word) => THING_WORDS.has(word));
  return key.toLowerCase() === "name" && !thing ? "person" : null;
}

const EMAILS = /[^\s@"]+@[^\s@"]+\.[^\s@"]+/g;
const ONE_EMAIL = /^[^\s@"]+@[^\s@"]+\.[^\s@"]+$/;
/** A latitude,longitude pair written into free text ("left at 51.501234,-0.141234"). */
const COORDINATE_PAIRS = /-?\d{1,3}\.\d{3,}\s*[,;/ ]\s*-?\d{1,3}\.\d{3,}/g;
export const COORDINATES_WITHHELD = "[position withheld]";
/** A field name as code writes one; anything else (a name, a sentence) is data used as a key. */
const FIELD_NAME = /^[\w.$:-]*$/;
/** Exact field names of a person record; any other key under a person field is masked, since a username can contain "by" or "name". */
const PERSON_RECORD_FIELDS = new Set([
  "id",
  "uuid",
  "name",
  "firstname",
  "lastname",
  "fullname",
  "displayname",
  "username",
  "mail",
  "email",
  "label",
  "phone",
  "active",
  "admin",
  "role",
  "type",
  "status",
  "enabled"
]);

/** One string under its field kind: email fields d***@domain, person fields initials, any other text with its emails masked. */
function maskLeaf(text: string, kind: FieldKind): string {
  if (kind === "email") return maskEmail(text);
  if (kind === "person") return ONE_EMAIL.test(text) ? maskEmail(text) : maskName(text);
  return text.replace(EMAILS, maskEmail);
}

/** Text with the policy applied: coordinate pairs withheld below exact, people masked unless exposed. */
function scrubText(text: string, kind: FieldKind, policy: AlarmRowPolicy): string {
  const placed = policy.precision === "exact" ? text : text.replace(COORDINATE_PAIRS, COORDINATES_WITHHELD);
  return policy.exposePii ? placed : maskLeaf(placed, kind);
}

/**
 * A field name with data masked, never a real field name: VRM can key a map by who did something
 * ({ acks: { "jane@x.com": "acknowledged", "Jane Doe": 1 } }). Emails are masked; a key that is not
 * shaped like a field name is masked as a name. Under a person or email field only known field names
 * stay, because a username ("jsmith") is shaped like a field name too.
 */
function maskKey(key: string, parentKind: FieldKind, policy: AlarmRowPolicy): string {
  const placed = scrubText(key, null, policy);
  if (policy.exposePii) return placed;
  if (parentKind !== null && !PERSON_RECORD_FIELDS.has(key.toLowerCase())) {
    return maskLeaf(placed, "person");
  }
  if (placed !== key || FIELD_NAME.test(key)) return placed;
  return maskName(key);
}

/** Below exact, a field that names a position, or an object coded as a location attribute, is dropped. */
function keepsPosition(key: string, value: unknown, policy: AlarmRowPolicy): boolean {
  if (policy.precision === "exact") return true;
  if (isLocationKey(key)) return false;
  return !(typeof value === "object" && value !== null && !Array.isArray(value) && hasLocationCode(value));
}

/**
 * A field value with the policy applied at every depth, before anything is stringified (security
 * review of the RR2 fixes: nested person data used to survive inside JSON text). Arrays keep their
 * field's kind; array items coded as location attributes are dropped like fields.
 */
function scrubValue(value: unknown, key: string, kind: FieldKind, policy: AlarmRowPolicy): unknown {
  if (typeof value === "string") return scrubText(value, kind, policy);
  if (Array.isArray(value)) {
    return value
      .filter((item: unknown) => keepsPosition("", item, policy))
      .map((item: unknown) => scrubValue(item, key, kind, policy));
  }
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([child, item]) => keepsPosition(child, item, policy))
      .map(([child, item]) => [
        maskKey(child, kind, policy),
        scrubValue(item, child, nestedKind(child, key, kind), policy)
      ])
  );
}

/**
 * Keeps scalar fields, turns nested values into capped JSON text, and caps the field count. The
 * spec leaves the fields open (release review 2, WS1 C2), so fields are judged by their names, at
 * every depth: below exact precision a field that names a position, or an object coded as a
 * location attribute, is dropped (a row coded as one keeps only its code), and unless
 * VRM_EXPOSE_PII=1 emails and the values of person fields (acknowledgedBy, user, ...) are masked.
 * Device, site and alarm names stay.
 */
export function toAlarmRow(record: Readonly<Record<string, unknown>>, policy: AlarmRowPolicy): Record<string, Scalar> {
  const locationRow = policy.precision !== "exact" && hasLocationCode(record);
  return Object.fromEntries(
    Object.entries(record)
      .slice(0, ALARM_FIELD_LIMIT)
      .filter(([key, value]) => (locationRow ? isCodeKey(key) : keepsPosition(key, value, policy)))
      .map(([key, value]): [string, Scalar] => {
        const field = maskKey(key, null, policy);
        if (value === null || value === undefined) return [field, null];
        if (typeof value === "number") return [field, Number.isFinite(value) ? value : null];
        if (typeof value === "boolean") return [field, value];
        const scrubbed = scrubValue(value, key, personKind(key), policy);
        const text = typeof scrubbed === "string" ? scrubbed : JSON.stringify(scrubbed);
        // Safety net: whatever path an address or a position took into the text, it leaves masked.
        const safe = scrubText(text, null, policy);
        return [field, safe.slice(0, ALARM_TEXT_LIMIT)];
      })
  );
}

export function toAlarmsReportDto(
  raw: AlarmsReportResponse,
  context: { readonly range: RangeDto; readonly page: number; readonly pageSize: number } & AlarmRowPolicy
): AlarmsReportDto {
  return {
    range: context.range,
    page: context.page,
    pageSize: context.pageSize,
    count: raw.data.length,
    hasMore: raw.data.length >= context.pageSize,
    alarms: raw.data.map((record) => toAlarmRow(record, context))
  };
}
