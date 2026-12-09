/**
 * stats domain: VRM endpoint wrappers for GET /installations/{idSite}/stats and /overallstats,
 * plus the site time zone lookup that every time-aware tool needs.
 *
 * Parameters and enums follow the official spec (StatsCommand.yaml / OverallStatsCommand.yaml,
 * fetched 2026-12-07). Response shapes were checked live against the demo account on the same day
 * (test/fixtures/stats). Schemas stay open to new fields.
 *
 * Owner: B1-B.
 */
import * as z from "zod";
import { isValidTimeZone } from "../../time.js";
import { isVrmError } from "../errors.js";
import type { VrmClient, VrmResponse } from "../http.js";

/** GET /stats `type` (spec enum, 2026-12-07). VRM's default is live_feed. */
export const STATS_TYPES = [
  "venus",
  "dc_inputs",
  "live_feed",
  "consumption",
  "solar_yield",
  "kwh",
  "generator",
  "generator-runtime",
  "custom",
  "forecast"
] as const;
export type StatsType = (typeof STATS_TYPES)[number];

/** GET /overallstats `type` (spec enum). The periods (today, week, month, year) are response keys, not types. */
export const OVERALL_STATS_TYPES = [
  "venus",
  "live_feed",
  "consumption",
  "solar_yield",
  "kwh",
  "generator",
  "generator-runtime",
  "custom"
] as const;
export type OverallStatsType = (typeof OVERALL_STATS_TYPES)[number];

/** GET /stats `interval` (spec enum). VRM's default is hours. */
export const STATS_INTERVALS = ["15mins", "hours", "2hours", "days", "weeks", "months", "years"] as const;
export type StatsInterval = (typeof STATS_INTERVALS)[number];

/** [timestamp ms, mean, min?, max?]; VRM adds min and max when it has them. */
const Point = z.array(z.number().nullable());
/** Per attribute code: data points, or false when the code has no data in the range. */
const StatsList = z.record(z.string(), z.union([z.array(Point), z.boolean()]));
/** Per attribute code: the total, or false when there is no data. */
const TotalsList = z.record(z.string(), z.union([z.number(), z.boolean(), z.null()]));
const InstanceStats = z.object({ instance: z.int(), stats: StatsList });
const InstanceTotals = z.object({ instance: z.int(), totals: TotalsList });

export const StatsResponse = z.object({
  success: z.literal(true),
  records: z.union([StatsList, z.array(InstanceStats), z.record(z.string(), InstanceStats)]),
  totals: z.union([TotalsList, z.array(InstanceTotals), z.record(z.string(), InstanceTotals)]).optional()
});
export type StatsResponse = z.infer<typeof StatsResponse>;

export interface StatsQuery {
  readonly idSite: number;
  readonly type: StatsType;
  readonly interval: StatsInterval;
  /** Unix seconds. */
  readonly start: number;
  /** Unix seconds. */
  readonly end: number;
  readonly attributeCodes?: readonly string[] | undefined;
  readonly showInstance?: boolean | undefined;
}

export function getStats(vrm: VrmClient, query: StatsQuery, signal?: AbortSignal): Promise<VrmResponse<StatsResponse>> {
  return vrm.getJson(
    {
      route: "installations.stats",
      params: { idSite: query.idSite },
      query: {
        type: query.type,
        interval: query.interval,
        start: query.start,
        end: query.end,
        "attributeCodes[]": query.attributeCodes,
        // The spec says "if included"; send it only when asked for.
        show_instance: query.showInstance === true ? 1 : undefined
      },
      signal
    },
    StatsResponse
  );
}

const Timeframe = z.object({
  totals: TotalsList,
  percentages: z.record(z.string(), z.union([z.number(), z.boolean(), z.null()])).optional()
});

/**
 * GET /overallstats. Live (2026-12-07) a legacy period type such as `today` answers
 * { success: true, records: [] }, so an empty array is accepted and means "no periods".
 */
export const OverallStatsResponse = z.object({
  success: z.literal(true),
  records: z.union([
    z.object({
      year: Timeframe.optional(),
      month: Timeframe.optional(),
      week: Timeframe.optional(),
      today: Timeframe.optional()
    }),
    z.array(z.unknown()).max(0)
  ])
});
export type OverallStatsResponse = z.infer<typeof OverallStatsResponse>;

export interface OverallStatsQuery {
  readonly idSite: number;
  readonly type: OverallStatsType;
  readonly attributeCodes?: readonly string[] | undefined;
}

export function getOverallStats(
  vrm: VrmClient,
  query: OverallStatsQuery,
  signal?: AbortSignal
): Promise<VrmResponse<OverallStatsResponse>> {
  return vrm.getJson(
    {
      route: "installations.overallStats",
      params: { idSite: query.idSite },
      query: { type: query.type, "attributeCodes[]": query.attributeCodes },
      signal
    },
    OverallStatsResponse
  );
}

const MeResponse = z.object({ success: z.literal(true), user: z.object({ id: z.int().positive() }) });
const SiteListResponse = z.object({
  success: z.literal(true),
  records: z.array(z.object({ idSite: z.int(), timezone: z.string().nullish() }))
});

/**
 * The IANA time zone VRM stores for a site (GET /users/me, then /users/{idUser}/installations
 * filtered by idSite; both are cached). Returns undefined when the site is not in the list or has
 * no zone. Errors propagate; callers decide whether to fall back.
 */
export async function getSiteTimeZone(
  vrm: VrmClient,
  idSite: number,
  signal?: AbortSignal
): Promise<string | undefined> {
  const me = await vrm.getJson({ route: "users.me", signal }, MeResponse);
  const sites = await vrm.getJson(
    { route: "users.installations", params: { idUser: me.data.user.id }, query: { idSite }, signal },
    SiteListResponse
  );
  const zone = sites.data.records.find((record) => record.idSite === idSite)?.timezone?.trim();
  return zone === undefined || zone === "" ? undefined : zone;
}

export interface SiteZone {
  readonly timeZone: string;
  /** "site": VRM's setting for the site; "utc-fallback": it could not be read, UTC is used. */
  readonly source: "site" | "utc-fallback";
}

/**
 * The site's zone for presets and local times, falling back to UTC when VRM cannot tell (site not
 * in the token's list, no zone, a zone this runtime does not know, or a lookup error other than a
 * rejected token). The tool's own request then reports any real access problem.
 */
export async function resolveSiteTimeZone(vrm: VrmClient, idSite: number, signal?: AbortSignal): Promise<SiteZone> {
  try {
    const zone = await getSiteTimeZone(vrm, idSite, signal);
    if (zone !== undefined && isValidTimeZone(zone)) return { timeZone: zone, source: "site" };
  } catch (error) {
    if (!isVrmError(error) || error.code === "auth" || signal?.aborted === true) throw error;
  }
  return { timeZone: "UTC", source: "utc-fallback" };
}
