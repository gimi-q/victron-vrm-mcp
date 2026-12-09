/**
 * The two fleet runs behind vrm_fleet_alarm_summary and vrm_fleet_soc_overview. Both start from
 * bulk endpoints and only fall back to one request per site where no bulk source exists:
 *
 * - Alarm summary: the extended installation list already carries every site's active alarm count
 *   and last-seen time (one request, plus /users/me). The optional details pass reads the alarm
 *   log of each alarmed site the result lists (the first `limit`), through the pool.
 * - SoC overview: one data-attribute search (bs>=0, up to 1,000 sites per page) answers for the
 *   whole fleet. That search needs admin rights on VRM; when it is refused (403) the run reads
 *   each site's latest SoC from its stats, through the pool.
 *
 * maxSeconds is one budget for the whole call, fixed at tool entry: the site list and the bulk
 * pages run under it (an AbortSignal plus a check between bulk pages), and the pool gets what is
 * left. A dry run reads only what its estimate needs and says which requests it sent.
 *
 * Both passes walk the whole installation list in idSite order and decide on each call which sites
 * belong to the pass, so a resume cursor stays valid when the alarm set or the bulk search changes
 * between pages (see cursor.ts).
 *
 * Owner: B2-G. Runtime-agnostic: no Node imports.
 */
import {
  NO_SOC,
  bulkReading,
  completeCoverage,
  fleetTimeZone,
  pendingCoverage,
  runCoverage,
  sitesWithAlarms,
  toFleetAlarmSummaryDto,
  toFleetSocDto
} from "../dto/fleet-engine.js";
import { readPoints } from "../dto/stats.js";
import { activeAlarmTexts } from "../dto/composites.js";
import { getAlarmLog } from "../vrm/endpoints/alarms.js";
import { searchByDataAttributes } from "../vrm/endpoints/fleet.js";
import { getStats } from "../vrm/endpoints/stats.js";
import { listInstallations, resolveIdUser } from "../vrm/endpoints/users.js";
import { VrmError, isVrmError } from "../vrm/errors.js";
import { START, decodeCursor, encodeCursor } from "./cursor.js";
import { estimateRun } from "./estimate.js";
import { planPass, runPool } from "./pool.js";
import type { FleetAlarmSummaryDto, FleetSocDto, SocReading } from "../dto/fleet-engine.js";
import type { VrmClient } from "../vrm/http.js";
import type { InstallationRecord } from "../vrm/endpoints/users.js";
import type { FleetCursor } from "./cursor.js";
import type { DryRunEstimate } from "./estimate.js";
import type { SiteOutcome } from "./pool.js";

/** What a fleet run needs from the tool call. */
export interface FleetContext {
  readonly vrm: VrmClient;
  readonly signal: AbortSignal | undefined;
  readonly now: () => number;
  /** Requests the rate limiter can send now, or null when unknown. */
  readonly headroom: () => Promise<number | null>;
  readonly progress?: ((done: number, total: number, message: string) => void) | undefined;
}

export interface FleetPassInput {
  readonly limit: number;
  readonly maxSeconds: number;
  readonly concurrency: number;
  readonly cursor?: string | undefined;
  readonly dryRun: boolean;
}

/** Alarm-log events read per site in the details pass (active events come first in VRM's order). */
export const ALARM_DETAIL_COUNT = 20;
/** Sites per page of the bulk SoC search (VRM's maximum). */
export const BULK_PAGE = 1000;
/** The bulk SoC query: every site with a battery SoC value. */
export const BULK_SOC_QUERY = "bs>=0";
/** Window read per site for its latest SoC in the per-site pass. */
export const SOC_WINDOW_MS = 2 * 3_600_000;

/**
 * The time budget of one fleet call, fixed at tool entry. `signal` fires when the budget runs out
 * or the caller cancels; `timer` alone tells the two apart.
 */
export interface RunBudget {
  readonly maxSeconds: number;
  readonly deadlineMs: number;
  readonly timer: AbortSignal;
  readonly signal: AbortSignal;
}

export function startBudget(context: FleetContext, maxSeconds: number): RunBudget {
  const timer = AbortSignal.timeout(maxSeconds * 1000);
  return {
    maxSeconds,
    deadlineMs: context.now() + maxSeconds * 1000,
    timer,
    signal: context.signal === undefined ? timer : AbortSignal.any([context.signal, timer])
  };
}

function budgetSpent(budget: RunBudget): VrmError {
  return new VrmError("timeout", {
    what: "The fleet run used its time budget before the per-site pass",
    why: `maxSeconds (${budget.maxSeconds} s) ran out while reading the site list or the bulk search`,
    hint: "Call again with a larger maxSeconds; the site list is cached for 2 minutes."
  });
}

/** Runs one pre-pass step under the budget; running out of budget becomes budgetSpent. */
async function underBudget<T>(
  context: FleetContext,
  budget: RunBudget,
  step: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  if (context.now() >= budget.deadlineMs) throw budgetSpent(budget);
  try {
    return await step(budget.signal);
  } catch (error) {
    if (budget.timer.aborted && context.signal?.aborted !== true) throw budgetSpent(budget);
    throw error;
  }
}

async function loadFleet(context: FleetContext, budget: RunBudget): Promise<InstallationRecord[]> {
  const idUser = await underBudget(context, budget, (signal) => resolveIdUser(context.vrm, undefined, signal));
  const { records } = (
    await underBudget(context, budget, (signal) => listInstallations(context.vrm, { idUser, extended: true }, signal))
  ).data;
  return records.toSorted((a, b) => a.idSite - b.idSite);
}

interface PassResult<T> {
  readonly outcomes: readonly SiteOutcome<T>[];
  readonly coverage: ReturnType<typeof runCoverage>;
  readonly estimate?: DryRunEstimate | undefined;
}

/** What a dry run knows about the requests around the per-site pass. */
interface DryRunCalls {
  /** Requests the dry run itself sent, in words, e.g. "user, site list". */
  readonly sent: string;
  /** Requests the run would send before the per-site pass that the dry run did not (bulk pages). */
  readonly fixedRequests: number;
  /** What one per-site request reads, e.g. "alarm-log". */
  readonly perSite: string;
  /** Appended when the estimate is a bound rather than exact. */
  readonly caveat?: string;
}

/**
 * Runs (or, for dryRun, prices) a per-site pass with resume support. `siteIds` is the whole fleet
 * in idSite order (the cursor is bound to it); `member` picks the sites this call's pass reads.
 */
async function sitePass<T>(
  context: FleetContext,
  input: FleetPassInput,
  budget: RunBudget,
  pass: {
    readonly kind: string;
    readonly siteIds: readonly number[];
    readonly member: (idSite: number) => boolean;
    readonly label: string;
    readonly dryRun: DryRunCalls;
    readonly task: (idSite: number, signal: AbortSignal) => Promise<T>;
  }
): Promise<PassResult<T>> {
  const { siteIds, member } = pass;
  const encode = (cursor: FleetCursor) => encodeCursor(pass.kind, siteIds, cursor);
  const cursor = input.cursor === undefined ? START : decodeCursor(input.cursor, pass.kind, siteIds);
  const plan = planPass(siteIds, cursor, member);
  if (input.dryRun) {
    const remaining = plan.order.length;
    const { sent, fixedRequests, perSite, caveat } = pass.dryRun;
    const estimate = estimateRun({
      sites: remaining,
      requestsPerSite: 1,
      fixedRequests,
      concurrency: input.concurrency,
      headroom: await context.headroom()
    });
    const bulk = fixedRequests === 0 ? "" : `${fixedRequests} more bulk search pages and `;
    return {
      outcomes: [],
      coverage: pendingCoverage(plan, input.cursor),
      estimate: {
        ...estimate,
        calls: `Dry run read: ${sent}. The run adds ${bulk}${remaining} ${perSite} requests, 1 per site${caveat ?? ""}.`
      }
    };
  }
  const run = await runPool({
    siteIds,
    cursor,
    member,
    concurrency: input.concurrency,
    deadlineMs: budget.deadlineMs,
    now: context.now,
    signal: context.signal,
    onProgress: (done, total) => context.progress?.(done, total, `${pass.label}: ${done} of ${total} sites`),
    task: pass.task
  });
  return { outcomes: run.outcomes, coverage: runCoverage(run, plan.members, encode) };
}

// ---------------------------------------------------------------------------------------------
// Alarm summary
// ---------------------------------------------------------------------------------------------

export async function fleetAlarmSummary(
  context: FleetContext,
  input: FleetPassInput & { readonly details: boolean }
): Promise<FleetAlarmSummaryDto> {
  const budget = startBudget(context, input.maxSeconds);
  const records = await loadFleet(context, budget);
  if (!input.details) {
    return toFleetAlarmSummaryDto({
      records,
      details: new Map(),
      limit: input.limit,
      coverage: completeCoverage(records.length)
    });
  }
  // Only the alarmed sites the result lists are read; which ones that is can change between pages.
  const listed = new Set(
    sitesWithAlarms(records)
      .slice(0, input.limit)
      .map((record) => record.idSite)
  );
  const pass = await sitePass(context, input, budget, {
    kind: "alarms",
    siteIds: records.map((record) => record.idSite),
    member: (idSite) => listed.has(idSite),
    label: "Alarm log",
    dryRun: { sent: "user, site list", fixedRequests: 0, perSite: "alarm-log" },
    task: async (idSite, signal) => {
      const page = await getAlarmLog(context.vrm, idSite, { page: 1, count: ALARM_DETAIL_COUNT }, signal);
      return activeAlarmTexts(page.records, context.now());
    }
  });
  return toFleetAlarmSummaryDto({
    records,
    details: new Map(pass.outcomes.map((outcome) => [outcome.idSite, outcome])),
    limit: input.limit,
    coverage: pass.coverage,
    estimate: pass.estimate
  });
}

// ---------------------------------------------------------------------------------------------
// SoC overview
// ---------------------------------------------------------------------------------------------

/** The bulk SoC search as read: readings by idSite, pages read, and whether paging finished. */
export interface BulkSoc {
  readonly readings: Map<number, SocReading>;
  readonly pages: number;
  readonly complete: boolean;
}

/**
 * The bulk SoC search, by idSite; undefined when VRM refuses it (no admin rights). Paging stops at
 * the first page with fewer than BULK_PAGE records, or after `maxPages`. Every page runs under the
 * budget, which is checked again before each page.
 */
export async function bulkSoc(
  context: FleetContext,
  budget: RunBudget,
  maxPages = Number.POSITIVE_INFINITY
): Promise<BulkSoc | undefined> {
  const readings = new Map<number, SocReading>();
  try {
    for (let page = 1; ; page += 1) {
      const { records } = (
        await underBudget(context, budget, (signal) =>
          searchByDataAttributes(context.vrm, { query: BULK_SOC_QUERY, page, count: BULK_PAGE }, signal)
        )
      ).data;
      for (const record of records) readings.set(record.idSite, bulkReading(record));
      if (records.length < BULK_PAGE) return { readings, pages: page, complete: true };
      if (page >= maxPages) return { readings, pages: page, complete: false };
    }
  } catch (error) {
    if (isVrmError(error) && error.code === "forbidden") return undefined;
    throw error;
  }
}

/** The dry-run wording and extra requests of the SoC pass, given what the bulk search showed. */
function socDryRun(bulk: BulkSoc | undefined, fleetSites: number): DryRunCalls {
  if (bulk === undefined) return { sent: "user, site list, 1 refused bulk search", fixedRequests: 0, perSite: "stats" };
  const sent = `user, site list, ${bulk.pages} bulk search page${bulk.pages === 1 ? "" : "s"}`;
  if (bulk.complete) return { sent, fixedRequests: 0, perSite: "stats" };
  return {
    sent,
    fixedRequests: Math.max(1, Math.ceil(fleetSites / BULK_PAGE) - bulk.pages),
    perSite: "stats",
    caveat: "; an upper bound, as later bulk pages may cover some of these sites"
  };
}

/** The latest SoC of one site from its stats (custom bs, 15-minute means over SOC_WINDOW_MS). */
export async function siteSoc(vrm: VrmClient, idSite: number, nowMs: number, signal: AbortSignal): Promise<SocReading> {
  const end = Math.floor(nowMs / 1000);
  const { data } = await getStats(
    vrm,
    {
      idSite,
      type: "custom",
      interval: "15mins",
      start: end - SOC_WINDOW_MS / 1000,
      end,
      attributeCodes: ["bs"]
    },
    signal
  );
  const series = Array.isArray(data.records) ? undefined : data.records.bs;
  const last = (Array.isArray(series) ? readPoints(series) : []).at(-1);
  return last === undefined ? NO_SOC : { socPercent: last.mean, atMs: last.t };
}

export async function fleetSocOverview(
  context: FleetContext,
  input: FleetPassInput & { readonly lowSocPercent: number }
): Promise<FleetSocDto> {
  const budget = startBudget(context, input.maxSeconds);
  const records = await loadFleet(context, budget);
  const names = new Map(records.map((record) => [record.idSite, record.name]));
  // A fresh dry run only needs to know whether the bulk search is allowed and what its first page
  // covers. A resumed one needs the exact list of the rest, as the cursor is bound to it.
  const pricing = input.dryRun && input.cursor === undefined;
  const bulk = await bulkSoc(context, budget, pricing ? 1 : Number.POSITIVE_INFINITY);
  // Sites the bulk search did not return (or every site, without admin rights) are read one by
  // one. A short bulk page cannot prove a site has no SoC: under VRM_ALLOWED_SITES the core
  // filters each page, so a page can come back short while later pages still hold allowed sites.
  // The bulk result is read again on every page, so a site the bulk search now covers leaves the
  // per-site pass.
  const inBulk = (idSite: number) => bulk?.readings.has(idSite) === true;
  const pass = await sitePass(context, input, budget, {
    kind: "soc",
    siteIds: records.map((record) => record.idSite),
    member: (idSite) => !inBulk(idSite),
    label: "SoC",
    dryRun: socDryRun(bulk, records.length),
    task: (idSite, signal) => siteSoc(context.vrm, idSite, context.now(), signal)
  });
  // Bulk readings belong to the first page only, so resumed pages never repeat them.
  const fromBulk: SiteOutcome<SocReading>[] =
    bulk === undefined || input.cursor !== undefined || input.dryRun
      ? []
      : [...bulk.readings.entries()]
          .filter(([idSite]) => names.has(idSite))
          .map(([idSite, value]) => ({ idSite, ok: true as const, value }));
  // Coverage is fleet-wide: sites the bulk search covers count as done on every page.
  const bulkCovered = records.filter((record) => inBulk(record.idSite)).length;
  return toFleetSocDto({
    names,
    timeZone: fleetTimeZone(records),
    outcomes: [...fromBulk, ...pass.outcomes],
    lowSocPercent: input.lowSocPercent,
    limit: input.limit,
    coverage: {
      ...pass.coverage,
      sitesTotal: pass.coverage.sitesTotal + bulkCovered,
      sitesDone: pass.coverage.sitesDone + bulkCovered
    },
    estimate: pass.estimate
  });
}
