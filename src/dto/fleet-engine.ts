/**
 * DTOs of the fleet tools (toolset fleet): the alarm summary and the SoC overview, plus the
 * coverage and estimate blocks every fleet result carries. The run logic is in src/fleet; this
 * module only shapes results. Output schemas are kept small on purpose: they are paid for in
 * every tools/list.
 *
 * Owner: B2-G. Runtime-agnostic: no Node imports.
 */
import * as z from "zod";
import { finiteOrNull, round } from "../units.js";
import { formatLocalIso, isValidTimeZone, epochMsOrNull } from "../time.js";
import type { FleetCursor } from "../fleet/cursor.js";
import type { DryRunEstimate } from "../fleet/estimate.js";
import type { PassPlan, PoolRun, SiteOutcome } from "../fleet/pool.js";
import type { InstallationRecord } from "../vrm/endpoints/users.js";

// ---------------------------------------------------------------------------------------------
// Shared blocks
// ---------------------------------------------------------------------------------------------

export const CoverageDto = z.object({
  sitesTotal: z.int(),
  sitesDone: z.int(),
  sitesFailed: z.int(),
  status: z.enum(["complete", "time", "rate_limited"]),
  nextCursor: z.string().nullable()
});
export type CoverageDto = z.infer<typeof CoverageDto>;

/**
 * Present only on a dry run: VRM requests and seconds the run would still take, and in `calls`
 * what the dry run itself read and what the run adds.
 */
export const EstimateDto = z.object({ requests: z.int(), seconds: z.int(), calls: z.string() }).optional();

/** Coverage of a run that needed no per-site pass, or of a pass over `total` sites that finished. */
export function completeCoverage(total: number): CoverageDto {
  return { sitesTotal: total, sitesDone: total, sitesFailed: 0, status: "complete", nextCursor: null };
}

/**
 * Coverage of a per-site pass over `total` sites. sitesDone comes from the cursor's done count, so a
 * site that joined the pass below the cursor (never read) keeps sitesDone below sitesTotal even
 * when the run is complete; if sites also left below the cursor, sitesDone can count a site that
 * left in place of one that joined, so it is an upper bound (docs/KNOWN-LIMITATIONS.md).
 */
export function runCoverage(
  run: Pick<PoolRun<unknown>, "outcomes" | "cursor" | "complete" | "stopReason">,
  total: number,
  encode: (cursor: FleetCursor) => string
): CoverageDto {
  return {
    sitesTotal: total,
    sitesDone: run.cursor.done,
    sitesFailed: run.outcomes.filter((outcome) => !outcome.ok).length,
    status: run.complete ? "complete" : (run.stopReason ?? "time"),
    nextCursor: run.complete ? null : encode(run.cursor)
  };
}

/** Coverage reported by a dry run: where the pass stands for the given cursor, nothing read. */
export function pendingCoverage(plan: PassPlan, encoded: string | undefined): CoverageDto {
  const complete = plan.order.length === 0;
  return {
    sitesTotal: plan.members,
    sitesDone: plan.done,
    sitesFailed: 0,
    status: complete ? "complete" : "time",
    nextCursor: complete ? null : (encoded ?? null)
  };
}

/**
 * The one zone a fleet result's times are written in: the sites' shared zone when they all have
 * the same valid one, else UTC. Times are local ISO 8601 with offset in that zone.
 */
export function fleetTimeZone(records: readonly { readonly timezone?: string | null | undefined }[]): string {
  const zones = new Set(records.map((record) => record.timezone));
  const [only] = zones;
  return zones.size === 1 && typeof only === "string" && isValidTimeZone(only) ? only : "UTC";
}

const localOrNull = (ms: number | null, timeZone: string): string | null =>
  ms === null ? null : formatLocalIso(ms, timeZone);

// ---------------------------------------------------------------------------------------------
// vrm_fleet_alarm_summary
// ---------------------------------------------------------------------------------------------

export const FleetAlarmSummaryDto = z.object({
  timeZone: z.string(),
  fleetSites: z.int(),
  sitesWithAlarms: z.int(),
  activeAlarms: z.int(),
  sites: z.array(
    z.object({
      idSite: z.int(),
      name: z.string(),
      activeAlarms: z.int(),
      lastSeen: z.string().nullable(),
      /** Absent when this call did not read the site (details=false, budget, failure): never []. */
      alarms: z.array(z.string()).optional()
    })
  ),
  coverage: CoverageDto,
  estimate: EstimateDto
});
export type FleetAlarmSummaryDto = z.infer<typeof FleetAlarmSummaryDto>;

/** Active alarm count of a site from the extended installation list (num_alarms, else the alarm flag). */
export function activeAlarmCount(record: InstallationRecord): number {
  if (typeof record.num_alarms === "number" && record.num_alarms > 0) return record.num_alarms;
  return record.alarm === true ? 1 : 0;
}

/** Sites with at least one active alarm, most alarms first, then by idSite. */
export function sitesWithAlarms(records: readonly InstallationRecord[]): InstallationRecord[] {
  return records
    .filter((record) => activeAlarmCount(record) > 0)
    .toSorted((a, b) => activeAlarmCount(b) - activeAlarmCount(a) || a.idSite - b.idSite);
}

export interface AlarmSummaryInput {
  readonly records: readonly InstallationRecord[];
  /** Per-site alarm texts read in this call, by idSite; other sites get no alarms field. */
  readonly details: ReadonlyMap<number, SiteOutcome<readonly string[]>>;
  readonly limit: number;
  readonly coverage: CoverageDto;
  readonly estimate?: DryRunEstimate | undefined;
}

const withEstimate = (estimate: DryRunEstimate | undefined) => (estimate === undefined ? {} : { estimate });

export function toFleetAlarmSummaryDto(input: AlarmSummaryInput): FleetAlarmSummaryDto {
  const alarmed = sitesWithAlarms(input.records);
  const timeZone = fleetTimeZone(input.records);
  return {
    timeZone,
    fleetSites: input.records.length,
    sitesWithAlarms: alarmed.length,
    activeAlarms: alarmed.reduce((sum, record) => sum + activeAlarmCount(record), 0),
    sites: alarmed.slice(0, input.limit).map((record) => {
      const detail = input.details.get(record.idSite);
      return {
        idSite: record.idSite,
        name: record.name,
        activeAlarms: activeAlarmCount(record),
        lastSeen: localOrNull(epochMsOrNull(record.last_timestamp), timeZone),
        ...(detail?.ok === true ? { alarms: [...detail.value] } : {})
      };
    }),
    coverage: input.coverage,
    ...withEstimate(input.estimate)
  };
}

// ---------------------------------------------------------------------------------------------
// vrm_fleet_soc_overview
// ---------------------------------------------------------------------------------------------

export const FleetSocDto = z.object({
  timeZone: z.string(),
  withSoc: z.int(),
  low: z.int(),
  minSocPercent: z.number().nullable(),
  meanSocPercent: z.number().nullable(),
  sites: z.array(
    z.object({ idSite: z.int(), name: z.string(), socPercent: z.number().nullable(), at: z.string().nullable() })
  ),
  coverage: CoverageDto,
  estimate: EstimateDto
});
export type FleetSocDto = z.infer<typeof FleetSocDto>;

export interface SocReading {
  readonly socPercent: number | null;
  readonly atMs: number | null;
}

export const NO_SOC: SocReading = { socPercent: null, atMs: null };

/** A SoC value VRM sent (number or numeric string), or null when it is missing or not a percentage. */
export function socOrNull(value: unknown): number | null {
  const number = finiteOrNull(value);
  return number !== null && number >= 0 && number <= 100 ? number : null;
}

/** Reading from a bulk attribute-search record (value_bs, lastTimestamp). */
export function bulkReading(record: { readonly value_bs?: unknown; readonly lastTimestamp?: unknown }): SocReading {
  const socPercent = socOrNull(record.value_bs);
  const at = record.lastTimestamp;
  return {
    socPercent,
    atMs: socPercent === null ? null : epochMsOrNull(typeof at === "number" || typeof at === "string" ? at : null)
  };
}

export interface SocOverviewInput {
  readonly names: ReadonlyMap<number, string>;
  /** Zone of every time in the result (see fleetTimeZone). */
  readonly timeZone: string;
  /** Sites read in this call, in fleet order. */
  readonly outcomes: readonly SiteOutcome<SocReading>[];
  readonly lowSocPercent: number;
  readonly limit: number;
  readonly coverage: CoverageDto;
  readonly estimate?: DryRunEstimate | undefined;
}

const DECIMALS = 1;

/** Lowest SoC first; sites without a value (or that failed) last, then by idSite. */
function bySoc(a: FleetSocDto["sites"][number], b: FleetSocDto["sites"][number]): number {
  if (a.socPercent !== b.socPercent) {
    if (a.socPercent === null) return 1;
    if (b.socPercent === null) return -1;
    return a.socPercent - b.socPercent;
  }
  return a.idSite - b.idSite;
}

export function toFleetSocDto(input: SocOverviewInput): FleetSocDto {
  const sites = input.outcomes
    .map((outcome) => {
      const reading = outcome.ok ? outcome.value : NO_SOC;
      return {
        idSite: outcome.idSite,
        name: input.names.get(outcome.idSite) ?? "",
        socPercent: round(reading.socPercent, DECIMALS),
        at: localOrNull(reading.atMs, input.timeZone)
      };
    })
    .toSorted(bySoc);
  const values = input.outcomes.flatMap((outcome) =>
    outcome.ok && outcome.value.socPercent !== null ? [outcome.value.socPercent] : []
  );
  return {
    timeZone: input.timeZone,
    withSoc: values.length,
    low: values.filter((value) => value < input.lowSocPercent).length,
    minSocPercent: values.length === 0 ? null : round(Math.min(...values), DECIMALS),
    meanSocPercent:
      values.length === 0 ? null : round(values.reduce((sum, value) => sum + value, 0) / values.length, DECIMALS),
    sites: sites.slice(0, input.limit),
    coverage: input.coverage,
    ...withEstimate(input.estimate)
  };
}
