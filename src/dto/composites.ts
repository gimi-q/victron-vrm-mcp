/**
 * Composite tools (toolset composites): answer-shaped results built from several existing VRM
 * endpoint calls. This module holds both the small read plans (which endpoints, in parallel, and
 * which failures a composite can live with) and the pure mappings, so all of it is unit- and
 * mutation-tested. Endpoint logic is never duplicated here; it is imported from src/vrm/endpoints.
 *
 * Partial failure: a composite reads several sources. A source failing with forbidden, not_found,
 * a VRM-side error or an invalid response becomes a note (or an "unknown" check) and the rest is
 * still returned. A rejected token, a site outside VRM_ALLOWED_SITES, the rate limit and
 * cancellation fail the whole call, because they say nothing about this one source.
 *
 * Owner: B2-G. Runtime-agnostic: no Node imports.
 */
import * as z from "zod";
import { addDays, formatLocalIso, localDate, resolvePreset, startOfLocalDay, epochMsOrNull } from "../time.js";
import { finiteOrNull, round } from "../units.js";
import { getAlarmLog } from "../vrm/endpoints/alarms.js";
import { getSystemOverview } from "../vrm/endpoints/installations.js";
import { getStats, resolveSiteTimeZone } from "../vrm/endpoints/stats.js";
import { listInstallations, resolveIdUser } from "../vrm/endpoints/users.js";
import { ValueEntry, getWidget } from "../vrm/endpoints/widgets.js";
import { VrmError, isVrmError } from "../vrm/errors.js";
import { toAlarmEventDto } from "./alarms.js";
import { isLocationAttribute } from "./location.js";
import { readPoints } from "./stats.js";
import type { AlarmLogRecord } from "../vrm/endpoints/alarms.js";
import type { DeviceRecord } from "../vrm/endpoints/installations.js";
import type { StatsResponse } from "../vrm/endpoints/stats.js";
import type { InstallationRecord } from "../vrm/endpoints/users.js";
import type { VrmClient } from "../vrm/http.js";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Failures that stop a whole composite instead of becoming a note. */
const FATAL = new Set(["auth", "site_not_allowed", "rate_limited"]);

/** True when a composite can carry on without the source that threw this. */
export function isSourceFailure(error: unknown): boolean {
  return isVrmError(error) && !FATAL.has(error.code);
}

type Settled<T> =
  { readonly ok: true; readonly value: T } | { readonly ok: false; readonly note: string; readonly error: VrmError };

/** Awaits a source; a source failure becomes a note, anything else (and cancellation) is thrown. */
export async function settle<T>(source: string, promise: Promise<T>, signal?: AbortSignal): Promise<Settled<T>> {
  try {
    return { ok: true, value: await promise };
  } catch (error) {
    if (signal?.aborted === true || !isSourceFailure(error)) throw error;
    return { ok: false, note: `${source}: ${(error as VrmError).what}`, error: error as VrmError };
  }
}

/** Codes that say most about what to do next, most actionable first. */
const PRECEDENCE = ["auth", "site_not_allowed", "rate_limited"] as const;

/**
 * The error to return when every source of a composite failed: auth, then site_not_allowed, then
 * rate_limited (with its retryAfterSeconds), then the first retryable error, else the first. A
 * retryable result gets a hint that names the tool to call again.
 */
export function mostActionable(errors: readonly [VrmError, ...VrmError[]], tool: string): VrmError {
  const chosen =
    PRECEDENCE.map((code) => errors.find((error) => error.code === code)).find((error) => error !== undefined) ??
    errors.find((error) => error.retryable) ??
    errors[0];
  if (!chosen.retryable) return chosen;
  return new VrmError(chosen.code, {
    what: chosen.what,
    ...(chosen.why === undefined ? {} : { why: chosen.why }),
    ...(chosen.httpStatus === undefined ? {} : { httpStatus: chosen.httpStatus }),
    ...(chosen.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: chosen.retryAfterSeconds }),
    ...(chosen.vrmErrorCode === undefined ? {} : { vrmErrorCode: chosen.vrmErrorCode }),
    ...(chosen.route === undefined ? {} : { route: chosen.route }),
    hint: `Every VRM source of ${tool} failed. Call ${tool} again${
      chosen.retryAfterSeconds === undefined ? " in a minute" : ` after ${chosen.retryAfterSeconds} s`
    }.`
  });
}

/** Throws mostActionable() when no source succeeded; a partial failure stays a degraded answer. */
export function throwIfAllFailed(sources: readonly Settled<unknown>[], tool: string): void {
  const errors = sources.flatMap((source) => (source.ok ? [] : [source.error]));
  if (errors.length === sources.length) throw mostActionable(errors as [VrmError, ...VrmError[]], tool);
}

/** Most alarm texts kept per site. */
export const MAX_ALARM_TEXTS = 5;

/** Active alarm texts from one alarm-log page ("description (device)"), at most MAX_ALARM_TEXTS. */
export function activeAlarmTexts(records: readonly AlarmLogRecord[], nowMs: number): readonly string[] {
  return records
    .map((record) => toAlarmEventDto(record, "UTC", nowMs))
    .filter((event) => event.active)
    .slice(0, MAX_ALARM_TEXTS)
    .map((event) => {
      const what = event.description ?? event.value ?? `alarm ${event.idAlarm}`;
      return event.device === null ? what : `${what} (${event.device})`;
    });
}

// ---------------------------------------------------------------------------------------------
// vrm_get_live_status
// ---------------------------------------------------------------------------------------------

/** A reading older than this is flagged stale. VRM logs every 1 to 15 minutes by default. */
export const STALE_AFTER_S = 30 * 60;
/** Stats window read for the latest power values, and its bucket size. */
export const LIVE_WINDOW_MS = 2 * HOUR_MS;
export const LIVE_BUCKET_MS = 15 * MINUTE_MS;

export const READING_NAMES = ["soc", "pv", "load", "grid", "battery"] as const;
export type ReadingName = (typeof READING_NAMES)[number];

/**
 * Codes of the venus stats set per reading, first match wins (live demo shape,
 * test/fixtures/stats/venus-show-instance.json). solar_yield is all PV (DC and AC coupled), Pdc
 * only DC-coupled PV; consumption is all loads, ac_loads only AC loads.
 */
export const VENUS_CODES: Readonly<Record<Exclude<ReadingName, "battery">, readonly string[]>> = {
  soc: ["bs"],
  pv: ["solar_yield", "Pdc"],
  load: ["consumption", "ac_loads"],
  grid: ["from_to_grid"]
};

export const ReadingDto = z.object({
  name: z.enum(READING_NAMES),
  value: z.number().nullable().describe("soc in %, the rest in W"),
  ageS: z.int().nullable(),
  stale: z.boolean()
});
export type ReadingDto = z.infer<typeof ReadingDto>;

export const LiveStatusDto = z.object({
  idSite: z.int(),
  readings: z.array(ReadingDto),
  stale: z.boolean().describe("Any reading missing or stale"),
  notes: z.array(z.string())
});
export type LiveStatusDto = z.infer<typeof LiveStatusDto>;

interface Sample {
  readonly value: number;
  readonly atMs: number;
}

/** Last point of each venus code, timed at the end of its 15-minute bucket (never after now). */
export function venusSamples(raw: StatsResponse, nowMs: number): Map<string, Sample> {
  const samples = new Map<string, Sample>();
  if (Array.isArray(raw.records)) return samples;
  for (const [code, series] of Object.entries(raw.records)) {
    if (!Array.isArray(series)) continue;
    const last = readPoints(series).at(-1);
    if (last !== undefined) samples.set(code, { value: last.mean, atMs: Math.min(last.t + LIVE_BUCKET_MS, nowMs) });
  }
  return samples;
}

/**
 * Battery monitor readings from the BatterySummary widget: SoC and power (V x I), with their age.
 * VRM's secondsAgo counts back from when it answered, so `asOfMs` must be the response's asOf, not
 * the time of the tool call: a widget served from the cache (or stale after an error) is older.
 */
export interface BatterySample {
  readonly soc: Sample | undefined;
  readonly powerW: Sample | undefined;
}

export function batterySample(data: Readonly<Record<string, unknown>>, asOfMs: number): BatterySample {
  const byCode = new Map<string, { value: number; secondsAgo: number }>();
  for (const entry of Object.values(data)) {
    const parsed = ValueEntry.safeParse(entry);
    if (!parsed.success) continue;
    const value = finiteOrNull(parsed.data.value ?? parsed.data.rawValue);
    const secondsAgo = finiteOrNull(parsed.data.secondsAgo);
    if (value !== null && secondsAgo !== null) byCode.set(parsed.data.code, { value, secondsAgo });
  }
  const sample = (value: number, secondsAgo: number): Sample => ({ value, atMs: asOfMs - secondsAgo * 1000 });
  const soc = byCode.get("SOC");
  const volts = byCode.get("V");
  const amps = byCode.get("I");
  return {
    soc: soc === undefined ? undefined : sample(soc.value, soc.secondsAgo),
    powerW:
      volts === undefined || amps === undefined
        ? undefined
        : sample(volts.value * amps.value, Math.max(volts.secondsAgo, amps.secondsAgo))
  };
}

/** The battery monitor's device instance from the system overview (first one, by VRM's order). */
export function batteryMonitorInstance(devices: readonly DeviceRecord[]): number | undefined {
  return devices.find((device) => device.name === "Battery Monitor" && typeof device.instance === "number")
    ?.instance as number | undefined;
}

export function toReading(name: ReadingName, sample: Sample | undefined, nowMs: number): ReadingDto {
  if (sample === undefined) return { name, value: null, ageS: null, stale: true };
  const ageS = Math.max(0, Math.round((nowMs - sample.atMs) / 1000));
  return { name, value: round(sample.value, name === "soc" ? 1 : 0), ageS, stale: ageS > STALE_AFTER_S };
}

export interface LiveSources {
  readonly venus: Map<string, Sample>;
  readonly battery: BatterySample;
  readonly notes: readonly string[];
}

export function toLiveStatusDto(idSite: number, sources: LiveSources, nowMs: number): LiveStatusDto {
  const fromVenus = (name: Exclude<ReadingName, "battery">) =>
    VENUS_CODES[name].map((code) => sources.venus.get(code)).find((sample) => sample !== undefined);
  // The widget's SoC is read seconds ago; the stats SoC is a 15-minute mean. Prefer the widget.
  const readings = [
    toReading("soc", sources.battery.soc ?? fromVenus("soc"), nowMs),
    toReading("pv", fromVenus("pv"), nowMs),
    toReading("load", fromVenus("load"), nowMs),
    toReading("grid", fromVenus("grid"), nowMs),
    toReading("battery", sources.battery.powerW, nowMs)
  ];
  return {
    idSite,
    readings,
    stale: readings.some((reading) => reading.stale),
    notes: [...sources.notes]
  };
}

/** The reads behind vrm_get_live_status: venus stats and system overview, then the battery widget. */
export async function readLiveStatus(
  vrm: VrmClient,
  idSite: number,
  nowMs: number,
  signal?: AbortSignal
): Promise<LiveStatusDto> {
  const end = Math.floor(nowMs / 1000);
  const [stats, overview] = await Promise.all([
    settle(
      "stats",
      getStats(vrm, { idSite, type: "venus", interval: "15mins", start: end - LIVE_WINDOW_MS / 1000, end }, signal),
      signal
    ),
    settle("system overview", getSystemOverview(vrm, idSite, signal), signal)
  ]);
  throwIfAllFailed([stats, overview], "vrm_get_live_status");
  const notes: string[] = [];
  if (!stats.ok) notes.push(stats.note);
  let battery: BatterySample = { soc: undefined, powerW: undefined };
  if (overview.ok) {
    const instance = batteryMonitorInstance(overview.value.data.records.devices);
    if (instance === undefined) {
      notes.push("battery: no battery monitor in the system overview");
    } else {
      const widget = await settle(
        "battery monitor",
        getWidget(vrm, { idSite, widget: "BatterySummary", instance }, signal),
        signal
      );
      if (widget.ok) battery = batterySample(widget.value.data.records.data, widget.value.asOf);
      else notes.push(widget.note);
    }
  } else {
    notes.push(overview.note);
  }
  return toLiveStatusDto(
    idSite,
    { venus: stats.ok ? venusSamples(stats.value.data, nowMs) : new Map<string, Sample>(), battery, notes },
    nowMs
  );
}

// ---------------------------------------------------------------------------------------------
// vrm_site_health_check
// ---------------------------------------------------------------------------------------------

export const CHECK_STATUSES = ["ok", "warn", "fail", "unknown"] as const;
export type CheckStatus = (typeof CHECK_STATUSES)[number];

/** Site last seen within this is connected; within OFFLINE_AFTER it is late; beyond it, offline. */
export const LATE_AFTER_MS = HOUR_MS;
export const OFFLINE_AFTER_MS = DAY_MS;
/** A device that last reported this long before the site itself is called silent. */
export const DEVICE_SILENT_MS = HOUR_MS;

export const HealthDto = z.object({
  idSite: z.int(),
  verdict: z.enum(CHECK_STATUSES),
  checks: z.array(
    z.object({ check: z.enum(["connection", "alarms", "devices"]), status: z.enum(CHECK_STATUSES), detail: z.string() })
  ),
  activeAlarms: z.array(z.string()),
  firmware: z.array(z.string())
});
export type HealthDto = z.infer<typeof HealthDto>;
type Check = HealthDto["checks"][number];

const RANK: Readonly<Record<CheckStatus, number>> = { ok: 0, unknown: 1, warn: 2, fail: 3 };

export function worstStatus(statuses: readonly CheckStatus[]): CheckStatus {
  return statuses.reduce<CheckStatus>((worst, status) => (RANK[status] > RANK[worst] ? status : worst), "ok");
}

export function formatAge(ms: number): string {
  if (ms < HOUR_MS) return `${Math.round(ms / MINUTE_MS)} min`;
  if (ms < 2 * DAY_MS) return `${Math.round(ms / HOUR_MS)} h`;
  return `${Math.round(ms / DAY_MS)} days`;
}

export function connectionCheck(lastSeenMs: number | null, nowMs: number): Check {
  if (lastSeenMs === null) return { check: "connection", status: "unknown", detail: "VRM has no last-seen time" };
  const age = Math.max(0, nowMs - lastSeenMs);
  const ago = `last data ${formatAge(age)} ago`;
  if (age <= LATE_AFTER_MS) return { check: "connection", status: "ok", detail: ago };
  if (age <= OFFLINE_AFTER_MS) return { check: "connection", status: "warn", detail: `late: ${ago}` };
  return { check: "connection", status: "fail", detail: `offline: ${ago}` };
}

export function alarmsCheck(texts: readonly string[], listedCount: number | null): Check {
  const count = Math.max(texts.length, listedCount ?? 0);
  if (count === 0) return { check: "alarms", status: "ok", detail: "no active alarms" };
  return { check: "alarms", status: "warn", detail: `${count} active alarm${count === 1 ? "" : "s"}` };
}

const deviceLabel = (device: DeviceRecord): string =>
  device.customName !== null && device.customName !== undefined && device.customName !== ""
    ? device.customName
    : (device.productName ?? device.name);

export function devicesCheck(devices: readonly DeviceRecord[], lastSeenMs: number | null): Check {
  const times = devices.map((device) => epochMsOrNull(device.lastConnection));
  const newest = lastSeenMs ?? Math.max(...times.map((time) => time ?? Number.NEGATIVE_INFINITY));
  const silent = devices.filter((_, index) => {
    const time = times[index] as number | null;
    return time !== null && newest - time > DEVICE_SILENT_MS;
  });
  if (silent.length === 0) return { check: "devices", status: "ok", detail: `${devices.length} devices reporting` };
  return {
    check: "devices",
    status: "warn",
    detail: `not reporting: ${silent.map((device) => deviceLabel(device)).join(", ")}`
  };
}

export function firmwareNotes(devices: readonly DeviceRecord[]): string[] {
  return devices.flatMap((device) =>
    device.firmwareVersion === null || device.firmwareVersion === undefined || device.firmwareVersion === ""
      ? []
      : [`${deviceLabel(device)}: ${device.firmwareVersion}`]
  );
}

const unknownCheck = (check: Check["check"], note: string): Check => ({ check, status: "unknown", detail: note });

export interface HealthSources {
  readonly site: Settled<InstallationRecord | undefined>;
  readonly alarms: Settled<readonly string[]>;
  readonly devices: Settled<readonly DeviceRecord[]>;
}

export function toHealthDto(idSite: number, sources: HealthSources, nowMs: number): HealthDto {
  const site = sources.site.ok ? sources.site.value : undefined;
  const lastSeenMs = site === undefined ? null : epochMsOrNull(site.last_timestamp);
  const listedAlarms = typeof site?.num_alarms === "number" ? site.num_alarms : null;
  const checks: Check[] = [
    sources.site.ok ? connectionCheck(lastSeenMs, nowMs) : unknownCheck("connection", sources.site.note),
    sources.alarms.ok ? alarmsCheck(sources.alarms.value, listedAlarms) : unknownCheck("alarms", sources.alarms.note),
    sources.devices.ok ? devicesCheck(sources.devices.value, lastSeenMs) : unknownCheck("devices", sources.devices.note)
  ];
  return {
    idSite,
    verdict: worstStatus(checks.map((check) => check.status)),
    checks,
    activeAlarms: sources.alarms.ok ? [...sources.alarms.value] : [],
    firmware: sources.devices.ok ? firmwareNotes(sources.devices.value) : []
  };
}

/** Alarm-log events read for the health check (active events come first). */
export const HEALTH_ALARM_COUNT = 20;

/** The reads behind vrm_site_health_check, in parallel: installation, alarm log, system overview. */
export async function readSiteHealth(
  vrm: VrmClient,
  idSite: number,
  nowMs: number,
  signal?: AbortSignal
): Promise<HealthDto> {
  const siteRecord = async () => {
    const idUser = await resolveIdUser(vrm, undefined, signal);
    const { records } = (await listInstallations(vrm, { idUser, idSite, extended: true }, signal)).data;
    return records.find((record) => record.idSite === idSite);
  };
  const [site, alarms, devices] = await Promise.all([
    settle("installation", siteRecord(), signal),
    settle(
      "alarm log",
      getAlarmLog(vrm, idSite, { page: 1, count: HEALTH_ALARM_COUNT }, signal).then((page) =>
        activeAlarmTexts(page.records, nowMs)
      ),
      signal
    ),
    settle(
      "system overview",
      getSystemOverview(vrm, idSite, signal).then((response) => response.data.records.devices),
      signal
    )
  ]);
  throwIfAllFailed([site, alarms, devices], "vrm_site_health_check");
  return toHealthDto(idSite, { site, alarms, devices }, nowMs);
}

// ---------------------------------------------------------------------------------------------
// vrm_get_energy_summary
// ---------------------------------------------------------------------------------------------

export const ENERGY_PRESETS = ["today", "yesterday", "thisWeek", "thisMonth", "last30d"] as const;
export type EnergyPreset = (typeof ENERGY_PRESETS)[number];

/**
 * [start, end) of a preset in the site's zone. Weeks start on Monday; last30d is the 30 local
 * days ending today, today included.
 */
export function energyRange(preset: EnergyPreset, timeZone: string, nowMs: number): { startMs: number; endMs: number } {
  const today = localDate(nowMs, timeZone);
  switch (preset) {
    case "today":
    case "yesterday":
    case "thisMonth": {
      const range = resolvePreset(preset, timeZone, nowMs);
      return { startMs: range.startMs, endMs: range.endMs };
    }
    case "thisWeek": {
      const weekday = new Date(Date.UTC(today.year, today.month - 1, today.day)).getUTCDay();
      return { startMs: startOfLocalDay(addDays(today, -((weekday + 6) % 7)), timeZone), endMs: nowMs };
    }
    case "last30d":
      return { startMs: startOfLocalDay(addDays(today, -29), timeZone), endMs: nowMs };
  }
}

/**
 * VRM kWh codes name an energy flow by source and destination (P PV, B battery, G grid; c
 * consumers, b battery, g grid): Pc is PV to consumers, Gb grid to battery, and so on, the same
 * flows as the Reports API kWh columns. All seven were seen on the demo account on 2026-12-08, and
 * these totals reconciled exactly with them (docs/evidence/live-demo-2026-12-08.md).
 * Each total adds the flows VRM sent; a total with none of its flows is left out.
 */
export const KWH_TOTALS = {
  solar: ["Pc", "Pb", "Pg"],
  consumption: ["Pc", "Bc", "Gc"],
  gridImport: ["Gc", "Gb"],
  gridExport: ["Pg", "Bg"],
  batteryCharge: ["Pb", "Gb"],
  batteryDischarge: ["Bc", "Bg"]
} as const;

/**
 * VRM also sends `kwh`, the sum of every flow. It is not a source-to-destination flow, so it is
 * reported as the total `allFlows` instead of in `flows`.
 */
export const VRM_SUM_CODE = "kwh";
export const ALL_FLOWS = "allFlows";

export type EnergyTotal = keyof typeof KWH_TOTALS | typeof ALL_FLOWS;
const TOTAL_NAMES = [...(Object.keys(KWH_TOTALS) as (keyof typeof KWH_TOTALS)[]), ALL_FLOWS] as const;

export const EnergySummaryDto = z.object({
  idSite: z.int(),
  preset: z.string(),
  start: z.string(),
  end: z.string(),
  timeZone: z.string(),
  totals: z.array(z.object({ name: z.enum(TOTAL_NAMES as unknown as [EnergyTotal]), kWh: z.number() })),
  flows: z.array(z.object({ code: z.string(), kWh: z.number() }))
});
export type EnergySummaryDto = z.infer<typeof EnergySummaryDto>;

/** kWh per code: VRM's total when it sends one, else the sum of the bucket values. */
export function kwhByCode(raw: StatsResponse): Map<string, number> {
  const kwh = new Map<string, number>();
  const records = Array.isArray(raw.records) ? {} : raw.records;
  const totals = raw.totals === undefined || Array.isArray(raw.totals) ? {} : raw.totals;
  for (const code of new Set([...Object.keys(records), ...Object.keys(totals)])) {
    const total = finiteOrNull(totals[code]);
    const series = records[code];
    const points = Array.isArray(series) ? readPoints(series) : [];
    const value = total ?? (points.length === 0 ? null : points.reduce((sum, point) => sum + point.mean, 0));
    if (value !== null) kwh.set(code, value);
  }
  return kwh;
}

const KWH_DECIMALS = 3;

export function toEnergySummaryDto(
  raw: StatsResponse,
  context: { idSite: number; preset: EnergyPreset; startMs: number; endMs: number; timeZone: string }
): EnergySummaryDto {
  const kwh = kwhByCode(raw);
  const sum = kwh.get(VRM_SUM_CODE);
  kwh.delete(VRM_SUM_CODE);
  const totals: { name: EnergyTotal; kWh: number }[] = (
    Object.entries(KWH_TOTALS) as [EnergyTotal, readonly string[]][]
  ).flatMap(([name, codes]) => {
    const present = codes.flatMap((code) => {
      const value = kwh.get(code);
      return value === undefined ? [] : [value];
    });
    if (present.length === 0) return [];
    return [
      {
        name,
        kWh: round(
          present.reduce((sum, value) => sum + value, 0),
          KWH_DECIMALS
        ) as number
      }
    ];
  });
  if (sum !== undefined) totals.push({ name: ALL_FLOWS, kWh: round(sum, KWH_DECIMALS) as number });
  return {
    idSite: context.idSite,
    preset: context.preset,
    start: formatLocalIso(context.startMs, context.timeZone),
    end: formatLocalIso(context.endMs, context.timeZone),
    timeZone: context.timeZone,
    totals,
    // A position is never a kWh flow: a location code in the reply is dropped, never echoed
    // (release review 2, NEW-2: this tool is exempt from the location guard on that basis).
    flows: [...kwh.entries()]
      .filter(([code]) => !isLocationAttribute(code))
      .map(([code, value]) => ({ code, kWh: round(value, KWH_DECIMALS) as number }))
  };
}

/** The reads behind vrm_get_energy_summary: the site's zone, then kWh stats per day for the preset. */
export async function readEnergySummary(
  vrm: VrmClient,
  idSite: number,
  preset: EnergyPreset,
  nowMs: number,
  signal?: AbortSignal
): Promise<EnergySummaryDto> {
  const zone = await resolveSiteTimeZone(vrm, idSite, signal);
  const range = energyRange(preset, zone.timeZone, nowMs);
  const response = await getStats(
    vrm,
    {
      idSite,
      type: "kwh",
      interval: "days",
      start: Math.floor(range.startMs / 1000),
      end: Math.floor(range.endMs / 1000)
    },
    signal
  );
  return toEnergySummaryDto(response.data, { idSite, preset, ...range, timeZone: zone.timeZone });
}
