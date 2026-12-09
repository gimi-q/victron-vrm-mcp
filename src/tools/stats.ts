/**
 * stats domain tools: time series (GET /stats) and period totals (GET /overallstats).
 * Declarative: VRM calls live in src/vrm/endpoints/stats.ts, mapping and range rules in
 * src/dto/stats.ts.
 *
 * Owner: B1-B.
 */
import * as z from "zod";
import {
  assertIntervalSpan,
  checkRangeInput,
  OverallStatsDto,
  requireCodesForCustom,
  resolveRange,
  StatsDto,
  toOverallStatsDto,
  toRangeDto,
  toStatsDto
} from "../dto/stats.js";
import { assertNoLocationCodes } from "../dto/location.js";
import { defineTool, registerVrmTool } from "../registry.js";
import { PRESETS } from "../time.js";
import {
  getOverallStats,
  getStats,
  OVERALL_STATS_TYPES,
  resolveSiteTimeZone,
  STATS_INTERVALS,
  STATS_TYPES
} from "../vrm/endpoints/stats.js";
import type { ToolHost } from "../registry.js";

const DAY_MS = 86_400_000;

export const idSite = z.int().positive().describe("From vrm_list_installations");
const attributeCodes = z
  .array(z.string().regex(/^[A-Za-z0-9_]{1,64}$/))
  .min(1)
  .max(20)
  .describe("e.g. bs, Pdc; required for type=custom");
export const preset = z.enum(PRESETS).describe("Site-local period; instead of start/end");
export const start = z.int().describe("Unix seconds (not ms)");
export const end = z.int().describe("Unix seconds (not ms); default now");

export const getStatsTool = defineTool({
  name: "vrm_get_stats",
  title: "Get site time series",
  toolset: "stats",
  description:
    "Get time series for one site from VRM: battery SoC and voltage, PV and load power, energy counters or forecasts, per attribute code. Use preset (today, yesterday, last7d, thisMonth, lastMonth in the site's time zone) or start/end in Unix seconds; default is the last 24 hours. detail=summary (default) gives min, max, mean, last and at most 96 averaged points per series (480 in total, but at least 8 per series past 60 series); detail=full gives every point. Values are in each code's VRM unit (W, V, %, kWh; type=kwh is kWh), rounded to 3 decimals. Max range per interval: 31 days for 15mins/hours/2hours, 180 for days, 140 for weeks, 24 months, 5 years.",
  input: z.strictObject({
    idSite,
    type: z.enum(STATS_TYPES).default("live_feed").describe("Series set"),
    interval: z.enum(STATS_INTERVALS).default("hours").describe("Bucket size"),
    preset: preset.optional(),
    start: start.optional(),
    end: end.optional(),
    attributeCodes: attributeCodes.optional(),
    showInstance: z.boolean().default(false).describe("Split series per device instance"),
    detail: z.enum(["summary", "full"]).default("summary").describe("full returns every point")
  }),
  output: StatsDto,
  errorHints: {
    output_too_large: { hint: "Use detail=summary, a shorter range, a coarser interval or fewer attributeCodes." }
  },
  handler: async (args, ctx) => {
    requireCodesForCustom(args.type, args.attributeCodes);
    assertNoLocationCodes("vrm_get_stats", args.attributeCodes, ctx.config.locationPrecision);
    checkRangeInput(args);
    const zone = await resolveSiteTimeZone(ctx.vrm, args.idSite, ctx.signal);
    const range = resolveRange(args, zone.timeZone, ctx.now(), DAY_MS);
    assertIntervalSpan(range, args.interval);
    const response = await getStats(
      ctx.vrm,
      {
        idSite: args.idSite,
        type: args.type,
        interval: args.interval,
        start: Math.floor(range.startMs / 1000),
        end: Math.floor(range.endMs / 1000),
        attributeCodes: args.attributeCodes,
        showInstance: args.showInstance
      },
      ctx.signal
    );
    return toStatsDto(response.data, {
      idSite: args.idSite,
      type: args.type,
      interval: args.interval,
      detail: args.detail,
      range: toRangeDto(range, zone.timeZone, zone.source),
      timeZone: zone.timeZone,
      locationPrecision: ctx.config.locationPrecision
    });
  }
});

export const getOverallStatsTool = defineTool({
  name: "vrm_get_overall_stats",
  title: "Get site totals by period",
  toolset: "stats",
  description:
    "Get one site's totals for today, this week, this month and this year as VRM defines those periods, with each attribute code's share in integer percent. type selects the set (venus, live_feed, consumption, solar_yield, kwh, generator, generator-runtime, or custom with attributeCodes). Totals are in each code's VRM unit; type=kwh totals are kWh. Use vrm_get_stats for a custom range. One VRM request, cached for 1 minute.",
  input: z.strictObject({
    idSite,
    type: z.enum(OVERALL_STATS_TYPES).default("kwh").describe("Set of codes; custom needs attributeCodes"),
    attributeCodes: attributeCodes.optional()
  }),
  output: OverallStatsDto,
  handler: async (args, ctx) => {
    requireCodesForCustom(args.type, args.attributeCodes);
    assertNoLocationCodes("vrm_get_overall_stats", args.attributeCodes, ctx.config.locationPrecision);
    const response = await getOverallStats(ctx.vrm, args, ctx.signal);
    return toOverallStatsDto(response.data, {
      idSite: args.idSite,
      type: args.type,
      locationPrecision: ctx.config.locationPrecision
    });
  }
});

export function register(host: ToolHost): void {
  registerVrmTool(host, getStatsTool);
  registerVrmTool(host, getOverallStatsTool);
}
