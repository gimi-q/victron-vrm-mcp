/**
 * Composite tools (toolset composites, on by default): one call answers a whole question about a
 * site by combining existing VRM endpoints. Declarative; the read plans and mappings live in
 * src/dto/composites.ts. Owner: B2-G.
 *
 * vrm_list_installations (core) already returns last seen and the active alarm count per site with
 * extended=true, from the same single request, so no separate enriched listing exists here.
 */
import * as z from "zod";
import {
  ENERGY_PRESETS,
  EnergySummaryDto,
  HealthDto,
  LiveStatusDto,
  readEnergySummary,
  readLiveStatus,
  readSiteHealth
} from "../dto/composites.js";
import { defineTool, registerVrmTool } from "../registry.js";
import type { ToolHost } from "../registry.js";

const idSite = z.int().positive().describe("From vrm_list_installations");

export const getLiveStatusTool = defineTool({
  name: "vrm_get_live_status",
  title: "Get a site's live power and battery status",
  toolset: "composites",
  description:
    "Get one site's current state: battery SoC (%), PV, load, grid and battery power (W), each with its age in seconds and a stale flag (missing or over 30 minutes old). Use it first for 'how is my system now'. PV, load and grid are VRM's latest 15-minute means (grid: VRM's from_to_grid, positive import, negative export); SoC and battery power (V x I, positive charging) come from the battery monitor. Refused sources are listed in notes. 3 VRM requests.",
  input: z.strictObject({ idSite }),
  output: LiveStatusDto,
  handler: async (args, ctx) => readLiveStatus(ctx.vrm, args.idSite, ctx.now(), ctx.signal)
});

export const siteHealthCheckTool = defineTool({
  name: "vrm_site_health_check",
  title: "Check a site's health",
  toolset: "composites",
  description:
    "Check one site for problems: a verdict (worst of ok, unknown, warn, fail) over three checks, connection (data within 1 hour ok, 24 hours late, else offline), active alarms (texts from the alarm log) and devices silent for over 1 hour, plus device firmware versions. A check VRM refuses is unknown. 4 VRM requests.",
  input: z.strictObject({ idSite }),
  output: HealthDto,
  handler: async (args, ctx) => readSiteHealth(ctx.vrm, args.idSite, ctx.now(), ctx.signal)
});

export const getEnergySummaryTool = defineTool({
  name: "vrm_get_energy_summary",
  title: "Summarise a site's energy flows",
  toolset: "composites",
  description:
    "Summarise one site's energy (kWh) for a period in its own time zone: totals for solar, consumption, grid import/export and battery charge/discharge, and each VRM flow code (source and destination: Pc PV to consumers, Gb grid to battery); allFlows is VRM's sum of every flow. Periods: today, yesterday, thisWeek (from Monday), thisMonth, last30d (incl. today). 3 VRM requests; vrm_get_stats covers other ranges.",
  input: z.strictObject({
    idSite,
    preset: z.enum(ENERGY_PRESETS).default("today").describe("Period")
  }),
  output: EnergySummaryDto,
  handler: async (args, ctx) => readEnergySummary(ctx.vrm, args.idSite, args.preset, ctx.now(), ctx.signal)
});

export function register(host: ToolHost): void {
  registerVrmTool(host, getLiveStatusTool);
  registerVrmTool(host, siteHealthCheckTool);
  registerVrmTool(host, getEnergySummaryTool);
}
