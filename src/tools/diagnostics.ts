/**
 * Diagnostics domain tools: device diagnostics, the data-attribute catalogue and the firmware
 * library. Keep this file declarative; logic lives in src/vrm/endpoints/diagnostics.ts and
 * src/dto/diagnostics.ts.
 */
import * as z from "zod";
import {
  DEFAULT_STALE_AFTER_S,
  DataAttributesDto,
  DiagnosticsDto,
  FirmwaresDto,
  toDataAttributesDto,
  toDiagnosticsDto,
  toFirmwaresDto
} from "../dto/diagnostics.js";
import { DEFAULT_TIME_ZONE, SiteIdInput, TimeZoneInput } from "../dto/vrm-fields.js";
import { defineTool, registerVrmTool } from "../registry.js";
import { getDataAttributes, getDiagnostics, getFirmwares } from "../vrm/endpoints/diagnostics.js";
import type { ToolHost } from "../registry.js";

const Limit = (max: number, fallback: number) => z.int().min(1).max(max).default(fallback).describe(`Max ${max}`);
const Offset = z.int().min(0).default(0).describe("Items to skip");

export const getDiagnosticsTool = defineTool({
  name: "vrm_get_diagnostics",
  title: "Get device diagnostics",
  toolset: "diagnostics",
  description:
    "Get the latest logged value of each device attribute on a site (code, value, unit, device, local time) with ageS and stale (older than staleAfterS, default 1800 s). GPS values follow VRM_LOCATION_PRECISION. count max 1000; filters apply within the page.",
  input: z.strictObject({
    idSite: SiteIdInput,
    page: z.int().min(1).max(10_000).default(1).describe("From 1"),
    count: z.int().min(1).max(1000).default(100).describe("Page size"),
    codes: z.array(z.string().min(1).max(32)).max(50).optional().describe("Attribute codes"),
    device: z.string().min(1).max(64).optional().describe("Device name contains"),
    instance: z.int().min(0).optional().describe("Device instance"),
    staleAfterS: z.int().min(60).max(604_800).default(DEFAULT_STALE_AFTER_S).describe("Stale after, s"),
    timeZone: TimeZoneInput
  }),
  output: DiagnosticsDto,
  errorHints: { forbidden: { hint: "Diagnostics need technician or admin rights on the site." } },
  handler: async (args, ctx) =>
    toDiagnosticsDto(await getDiagnostics(ctx.vrm, args.idSite, { page: args.page, count: args.count }, ctx.signal), {
      idSite: args.idSite,
      page: args.page,
      count: args.count,
      staleAfterS: args.staleAfterS,
      timeZone: args.timeZone ?? DEFAULT_TIME_ZONE,
      nowMs: ctx.now(),
      filter: { codes: args.codes, device: args.device, instance: args.instance },
      locationPrecision: ctx.config.locationPrecision
    })
});

export const getDataAttributesTool = defineTool({
  name: "vrm_get_data_attributes",
  title: "Get data attribute catalogue",
  toolset: "diagnostics",
  description:
    "Search the VRM data attribute catalogue (id, code, description, unit, type) to decode codes or ids seen in stats, diagnostics or alarms. Sorted by id; limit max 1000, page with offset.",
  input: z.strictObject({
    search: z.string().min(1).max(64).optional().describe("Text in code or description"),
    limit: Limit(1000, 100),
    offset: Offset
  }),
  output: DataAttributesDto,
  // The catalogue is account-wide, so the generic "no access to the requested site" hint misleads.
  errorHints: {
    forbidden: {
      hint: "VRM refused the data attribute catalogue for this token; it is not tied to a site. Check what the token may read.",
      nextTool: "vrm_capabilities"
    }
  },
  handler: async (args, ctx) => toDataAttributesDto(await getDataAttributes(ctx.vrm, ctx.signal), args)
});

export const getFirmwaresTool = defineTool({
  name: "vrm_get_firmwares",
  title: "Get firmware library",
  toolset: "diagnostics",
  description:
    "List firmware files VRM offers per Victron product id (version, minimum version, file, md5). VRM requires feedChannel and victronConnectVersion. limit max 500, page with offset.",
  input: z.strictObject({
    feedChannel: z.string().min(1).max(32).describe("e.g. release"),
    victronConnectVersion: z
      .string()
      .regex(/^\d+(\.\d+){0,3}$/)
      .describe("e.g. 6.10"),
    productId: z.string().min(1).max(16).optional().describe("e.g. 0xA320"),
    limit: Limit(500, 50),
    offset: Offset
  }),
  output: FirmwaresDto,
  handler: async (args, ctx) =>
    toFirmwaresDto(
      await getFirmwares(
        ctx.vrm,
        { feedChannel: args.feedChannel, victronConnectVersion: args.victronConnectVersion },
        ctx.signal
      ),
      args
    )
});

export function register(host: ToolHost): void {
  registerVrmTool(host, getDiagnosticsTool);
  registerVrmTool(host, getDataAttributesTool);
  registerVrmTool(host, getFirmwaresTool);
}
