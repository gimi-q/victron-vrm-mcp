/**
 * reports domain tools: the VRM Reports API (data download, production report, alarms report).
 * Declarative: VRM calls live in src/vrm/endpoints/reports.ts, CSV reading in src/csv, mapping in
 * src/dto/reports.ts.
 *
 * Owner: B1-B.
 */
import * as z from "zod";
import {
  AlarmsReportDto,
  assertLogFormat,
  assertReportSpan,
  DownloadDto,
  ProductionReportDto,
  toAlarmsReportDto,
  toDownloadResult,
  toProductionReportDto
} from "../dto/reports.js";
import { checkRangeInput, resolveRange, toRangeDto } from "../dto/stats.js";
import { defineTool, registerVrmTool } from "../registry.js";
import { canonicalTimeZone, isValidTimeZone } from "../time.js";
import {
  DOWNLOAD_FORMATS,
  DOWNLOAD_TYPES,
  downloadReport,
  getAlarmsReport,
  getProductionReport
} from "../vrm/endpoints/reports.js";
import { resolveSiteTimeZone } from "../vrm/endpoints/stats.js";
import { end, idSite, preset, start } from "./stats.js";
import type { SiteZone } from "../vrm/endpoints/stats.js";
import type { ToolContext, ToolHost } from "../registry.js";

const DAY_MS = 86_400_000;

const siteIds = z.array(z.int().positive()).min(1).max(50).describe("idSite values");
const timeZone = z
  .string()
  .refine(isValidTimeZone, "unknown IANA time zone")
  .overwrite((zone) => canonicalTimeZone(zone) ?? zone)
  .describe("IANA zone; default: the first site's");

/** The zone named in the request, else the site's, else UTC. */
async function zoneFor(
  ctx: ToolContext,
  idSite: number,
  requested?: string
): Promise<SiteZone | { timeZone: string; source: "request" }> {
  return requested === undefined
    ? resolveSiteTimeZone(ctx.vrm, idSite, ctx.signal)
    : { timeZone: requested, source: "request" };
}

const seconds = (ms: number) => Math.floor(ms / 1000);

export const downloadReportTool = defineTool({
  name: "vrm_download_report",
  title: "Download site data report",
  toolset: "reports",
  description:
    "Download one site's logged data from the VRM Reports API. type=kwh (default) gives energy flows per 15 minutes in kWh; type=log gives every logged device value (wide). format=csv is parsed into columns (device group, name, unit) with blank cells as null: detail=summary (default) returns per-column min, max, mean and last, detail=full also returns up to maxRows rows. format=xlsx or xls returns the file as an embedded resource (data.file names it). GPS columns follow VRM_LOCATION_PRECISION; a type=log xlsx/xls needs exact. Range: preset in the site's time zone, or start/end in Unix seconds; default the last 24 hours; at most 365 days. VRM may instead answer that it will email the report (status=emailed): nothing is returned then, and calling again sends another email.",
  annotations: { idempotentHint: false },
  input: z.strictObject({
    idSite,
    type: z.enum(DOWNLOAD_TYPES).default("kwh").describe("Report type"),
    format: z.enum(DOWNLOAD_FORMATS).default("csv").describe("csv is parsed; xlsx/xls is a file"),
    preset: preset.optional(),
    start: start.optional(),
    end: end.optional(),
    detail: z.enum(["summary", "full"]).default("summary").describe("full adds rows"),
    columns: z
      .array(z.string().min(1).max(64))
      .min(1)
      .max(30)
      .optional()
      .describe("Keep columns whose device or name contains any of these, e.g. Battery"),
    maxRows: z.int().min(1).max(1000).default(100).describe("Rows with detail=full")
  }),
  output: DownloadDto,
  errorHints: {
    output_too_large: {
      hint: "Narrow the date range (start/end or a shorter preset), or use format=csv with detail=summary; detail=full needs fewer columns or a smaller maxRows."
    }
  },
  handler: async (args, ctx) => {
    checkRangeInput(args);
    const precision = ctx.config.locationPrecision;
    assertLogFormat(args.type, args.format, precision);
    const zone = await zoneFor(ctx, args.idSite);
    const range = resolveRange(args, zone.timeZone, ctx.now(), DAY_MS);
    assertReportSpan(range);
    const response = await downloadReport(
      ctx.vrm,
      {
        idSite: args.idSite,
        startTime: seconds(range.startMs),
        endTime: seconds(range.endMs),
        type: args.type,
        format: args.format
      },
      ctx.signal
    );
    return toDownloadResult(response.data, {
      ...args,
      precision,
      range: toRangeDto(range, zone.timeZone, zone.source)
    });
  }
});

export const getProductionReportTool = defineTool({
  name: "vrm_get_production_report",
  title: "Get energy production report",
  toolset: "reports",
  description:
    "Get the VRM Reports API production report for one or more sites: energy per source (PV, grid, generator) and consumption per source, battery charge and discharge, all in kWh, plus generator and system run hours, last seen time and firmware. Use it to compare sites or for monthly energy figures. Range: preset or start/end in Unix seconds; default the last 24 hours; at most 365 days; computed in timeZone (default the first site's zone). 1 to 50 site ids.",
  input: z.strictObject({
    siteIds,
    preset: preset.optional(),
    start: start.optional(),
    end: end.optional(),
    timeZone: timeZone.optional()
  }),
  output: ProductionReportDto,
  handler: async (args, ctx) => {
    checkRangeInput(args);
    const zone = await zoneFor(ctx, args.siteIds[0] as number, args.timeZone);
    const range = resolveRange(args, zone.timeZone, ctx.now(), DAY_MS);
    assertReportSpan(range);
    const response = await getProductionReport(
      ctx.vrm,
      { start: seconds(range.startMs), end: seconds(range.endMs), siteIds: args.siteIds, timezone: zone.timeZone },
      ctx.signal
    );
    return toProductionReportDto(response.data, toRangeDto(range, zone.timeZone, zone.source));
  }
});

export const getAlarmsReportTool = defineTool({
  name: "vrm_get_alarms_report",
  title: "Get alarms report",
  toolset: "reports",
  description:
    "Get the VRM Reports API alarms report for one or more sites: alarm rows with VRM's fields (site, device, description, started, cleared); people masked and positions dropped unless the operator allows them. Use it for alarm history across sites; for one site's fault log use the alarms toolset. Paged: page from 1, pageSize 1 to 100 (default 50); hasMore means ask for the next page. Range: preset or start/end in Unix seconds; default the last 24 hours; at most 365 days; times in timeZone (default the first site's zone). 1 to 50 site ids.",
  input: z.strictObject({
    siteIds,
    preset: preset.optional(),
    start: start.optional(),
    end: end.optional(),
    timeZone: timeZone.optional(),
    page: z.int().min(1).max(10000).default(1).describe("Page number"),
    pageSize: z.int().min(1).max(100).default(50).describe("Rows per page")
  }),
  output: AlarmsReportDto,
  handler: async (args, ctx) => {
    checkRangeInput(args);
    const zone = await zoneFor(ctx, args.siteIds[0] as number, args.timeZone);
    const range = resolveRange(args, zone.timeZone, ctx.now(), DAY_MS);
    assertReportSpan(range);
    const response = await getAlarmsReport(
      ctx.vrm,
      {
        start: seconds(range.startMs),
        end: seconds(range.endMs),
        siteIds: args.siteIds,
        timezone: zone.timeZone,
        pageSize: args.pageSize,
        pageNumber: args.page
      },
      ctx.signal
    );
    return toAlarmsReportDto(response.data, {
      range: toRangeDto(range, zone.timeZone, zone.source),
      page: args.page,
      pageSize: args.pageSize,
      precision: ctx.config.locationPrecision,
      exposePii: ctx.config.exposePii
    });
  }
});

export function register(host: ToolHost): void {
  registerVrmTool(host, downloadReportTool);
  registerVrmTool(host, getProductionReportTool);
  registerVrmTool(host, getAlarmsReportTool);
}
