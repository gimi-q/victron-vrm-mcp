/**
 * Dynamic ESS domain tools: scheduler inputs, site DESS configuration (with fixed price slots),
 * per-vehicle DESS settings and the last forecast reset. Keep this file declarative; logic lives
 * in src/vrm/endpoints/dess.ts and src/dto/dess.ts.
 */
import * as z from "zod";
import {
  DessSettingsDto,
  DynamicEssDto,
  ForecastResetDto,
  VehicleDessDto,
  toDessSettingsDto,
  toDynamicEssDto,
  toForecastResetDto,
  toVehicleDessDto
} from "../dto/dess.js";
import { DEFAULT_TIME_ZONE, SiteIdInput, TimeZoneInput, vrmSeconds } from "../dto/vrm-fields.js";
import { defineTool, registerVrmTool } from "../registry.js";
import {
  RESET_TYPES,
  getDessSettings,
  getDynamicEss,
  getLastForecastReset,
  getVehicleDessSettings
} from "../vrm/endpoints/dess.js";
import type { ToolHost } from "../registry.js";

export const getDynamicEssTool = defineTool({
  name: "vrm_get_dynamic_ess",
  title: "Get Dynamic ESS scheduler inputs",
  toolset: "dess",
  description:
    "Get the Dynamic ESS scheduler inputs of a site: minimum SoC (%), last-hour consumption and solar (kWh), zone, currency, EVs (SoC, target, ready-by) and active charging sessions. start in Unix seconds (default: this hour).",
  input: z.strictObject({
    idSite: SiteIdInput,
    start: z.int().positive().optional().describe("Period start, Unix s"),
    timeZone: TimeZoneInput
  }),
  output: DynamicEssDto,
  handler: async (args, ctx) => {
    const start = args.start === undefined ? undefined : vrmSeconds("start", args.start);
    const raw = await getDynamicEss(ctx.vrm, args.idSite, start, ctx.signal);
    return toDynamicEssDto(raw, args.idSite, args.timeZone ?? DEFAULT_TIME_ZONE);
  }
});

export const getDynamicEssSettingsTool = defineTool({
  name: "vrm_get_dynamic_ess_settings",
  title: "Get Dynamic ESS settings",
  toolset: "dess",
  description:
    "Get a site's Dynamic ESS configuration: on/off, battery kWh and cycle cost per kWh, power limits (kW), grid restriction, dynamic or fixed prices (local HH:MM slots), and the EV ids. configured is false if DESS was never set up.",
  input: z.strictObject({ idSite: SiteIdInput }),
  output: DessSettingsDto,
  handler: async (args, ctx) => toDessSettingsDto(await getDessSettings(ctx.vrm, args.idSite, ctx.signal), args.idSite)
});

export const getVehicleDessSettingsTool = defineTool({
  name: "vrm_get_vehicle_dess_settings",
  title: "Get EV Dynamic ESS settings",
  toolset: "dess",
  description:
    "Get one EV's Dynamic ESS settings: target SoC (%), default ready-by (local HH:MM), optimal charging, charge rate (kW) and capacity (kWh) overrides. idVehicle comes from vrm_get_dynamic_ess.",
  input: z.strictObject({
    idSite: SiteIdInput,
    idVehicle: z.string().min(1).max(64).describe("From vrm_get_dynamic_ess"),
    timeZone: TimeZoneInput
  }),
  output: VehicleDessDto,
  errorHints: {
    not_found: { hint: "No settings for this vehicle; check idVehicle.", nextTool: "vrm_get_dynamic_ess" }
  },
  handler: async (args, ctx) =>
    toVehicleDessDto(
      await getVehicleDessSettings(ctx.vrm, args.idSite, args.idVehicle, ctx.signal),
      args.idSite,
      args.timeZone ?? DEFAULT_TIME_ZONE
    )
});

export const getForecastResetTool = defineTool({
  name: "vrm_get_reset_forecasts",
  title: "Get last forecast reset",
  toolset: "dess",
  description:
    "Check when a site's solar or consumption forecast was last reset (forecasts ignore older data); useful when forecasts look wrong after a system change. lastReset is a local ISO time, null if never; idSite is an integer id.",
  input: z.strictObject({
    idSite: SiteIdInput,
    resetType: z.enum(RESET_TYPES).describe("Which forecast"),
    timeZone: TimeZoneInput
  }),
  output: ForecastResetDto,
  handler: async (args, ctx) =>
    toForecastResetDto(await getLastForecastReset(ctx.vrm, args.idSite, args.resetType, ctx.signal), {
      idSite: args.idSite,
      resetType: args.resetType,
      timeZone: args.timeZone ?? DEFAULT_TIME_ZONE
    })
});

export function register(host: ToolHost): void {
  registerVrmTool(host, getDynamicEssTool);
  registerVrmTool(host, getDynamicEssSettingsTool);
  registerVrmTool(host, getVehicleDessSettingsTool);
  registerVrmTool(host, getForecastResetTool);
}
