/**
 * Dynamic ESS domain: VRM endpoint wrappers for the DESS scheduler inputs, the site's DESS
 * configuration, per-vehicle DESS settings and the last forecast reset.
 *
 * Shapes follow the official OpenAPI fragments (2026-12-02). Live facts (demo, 2026-12-07):
 * - dynamic-ess-settings answers HTTP 200 success:false "No settings found for this site" when
 *   DESS was never configured; that is a valid state, returned as `null` here.
 * - reset-forecasts needs resetType=solar|consumption although the spec lists no parameter.
 * - dynamic-ess and vehicle-dess-settings answer 403 for the demo user.
 * - dynamic-ess answers HTTP 400 "No ESS settings found for this installation" (spec,
 *   DynamicESSCommand.yaml) on a site without DESS; that becomes a not_found that says so.
 */
import * as z from "zod";
import { VrmError, isVrmError } from "../errors.js";
import type { VrmClient } from "../http.js";

const Num = z.number().nullish();
const Flag = z.union([z.boolean(), z.number()]).nullish();

const Defaults = z.object({ targetSOC: Num, handOffTime: z.string().nullish() }).nullish();
const Effective = z
  .object({ targetSoc: Num, handOffTimestamp: Num, isTargetSocEditable: Flag, hasCustomSchedule: Flag })
  .nullish();

/** The vehicle fields the three DESS endpoints share (each sends a subset). */
export const DessVehicle = z.object({
  idVehicle: z.union([z.string(), z.number()]).transform(String),
  instance: z.int().nullish(),
  name: z.string().nullish(),
  customName: z.string().nullish(),
  isPluggedIn: Flag,
  batteryCapacity: Num,
  maxChargeRate: Num,
  currentSoc: Num,
  targetSOC: Num,
  handOffTime: z.string().nullish(),
  optimalChargingEnabled: Flag,
  chargeNowTriggeredAt: Num,
  customMaxChargeRate: Num,
  customMinChargeRate: Num,
  customBatteryCapacity: Num,
  dessSettings: z
    .object({
      targetSOC: Num,
      handOffTime: z.string().nullish(),
      optimalChargingEnabled: Flag,
      customMaxChargeRate: Num,
      customBatteryCapacity: Num
    })
    .nullish(),
  defaults: Defaults,
  effective: Effective
});
export type DessVehicle = z.infer<typeof DessVehicle>;

export const DessSession = z.object({
  evcsInstance: z.union([z.string(), z.number()]).nullish(),
  evInstance: z.union([z.string(), z.number()]).nullish(),
  batteryCapacity: Num,
  maxChargeRate: Num,
  currentSoC: Num,
  targetSoC: Num,
  handoffTimestamp: Num
});
export type DessSession = z.infer<typeof DessSession>;

/** GET /installations/{idSite}/dynamic-ess. Shape: test/fixtures/dess/dynamic-ess.json. */
export const DynamicEssResponse = z.object({
  success: z.literal(true),
  data: z.object({
    historicalData: z.object({ essMinSoc: Num, lastHourConsumption: Num, lastHourProduction: Num }).nullish(),
    timezone: z.string().nullish(),
    currency: z.string().nullish(),
    vehicles: z.array(DessVehicle).nullish(),
    evChargingSessions: z.array(DessSession).nullish()
  })
});
export type DynamicEssData = z.infer<typeof DynamicEssResponse>["data"];

export async function getDynamicEss(
  vrm: VrmClient,
  idSite: number,
  start: number | undefined,
  signal?: AbortSignal
): Promise<DynamicEssData> {
  try {
    const { data } = await vrm.getJson(
      { route: "installations.dynamicEss", params: { idSite }, query: { start }, signal },
      DynamicEssResponse
    );
    return data.data;
  } catch (error) {
    if (isNoEssSettings(error)) throw noDynamicEss(error);
    throw error;
  }
}

/** VRM's 400 for a site where Dynamic ESS was never set up (regression WS2 F5). */
function isNoEssSettings(error: unknown): error is VrmError {
  return isVrmError(error) && error.code === "bad_request" && /no ess settings/i.test(error.why ?? "");
}

function noDynamicEss(error: VrmError): VrmError {
  return new VrmError("not_found", {
    what: "Dynamic ESS is not set up on this site",
    // isNoEssSettings matched VRM's message, so there is one.
    why: error.why as string,
    httpStatus: 400,
    route: "installations.dynamicEss",
    hint: "Nothing to read until Dynamic ESS is configured in VRM; vrm_get_dynamic_ess_settings then reports configured:true."
  });
}

export const PriceSlot = z.object({ from: z.string(), to: z.string(), price: z.union([z.number(), z.string()]) });
export const PriceSchedule = z.array(z.object({ days: z.array(z.number()), schedule: z.array(PriceSlot) })).nullish();
export type PriceSchedule = z.infer<typeof PriceSchedule>;

export const DessConfiguration = z.object({
  isOn: Flag,
  batteryCapacity: Num,
  batteryCosts: Num,
  batteryFlowRestriction: z.string().nullish(),
  chargePower: Num,
  dischargePower: Num,
  maxPowerFromGrid: Num,
  maxPowerToGrid: Num,
  gridSell: Flag,
  buyPriceType: Flag,
  sellPriceType: Flag,
  buyPriceFormula: z.string().nullish(),
  sellPriceFormula: z.string().nullish(),
  buyPriceSchedule: PriceSchedule,
  sellPriceSchedule: PriceSchedule,
  isGreenModeOn: Flag,
  isPeriodicFullChargeOn: Flag,
  periodicFullChargeDuration: Num,
  periodicFullChargeInterval: Num
});
export type DessConfiguration = z.infer<typeof DessConfiguration>;

/** GET /installations/{idSite}/dynamic-ess-settings. Shape: test/fixtures/dess/settings.json. */
export const DessSettingsResponse = z.object({
  success: z.literal(true),
  data: DessConfiguration,
  // A VIN-keyed map; PHP sends [] when it is empty.
  vehicle_data: z
    .union([z.record(z.string(), DessVehicle), z.array(DessVehicle)])
    .nullish()
    .transform((value) => (value === null || value === undefined ? [] : Object.values(value)))
});
export type DessSettings = z.infer<typeof DessSettingsResponse>;

/** VRM's answer for a site where DESS was never configured. */
export function isNoDessSettings(error: unknown): boolean {
  return (
    isVrmError(error) && error.code === "api_error" && error.why !== undefined && /no settings found/i.test(error.why)
  );
}

/** The site's DESS configuration, or null when DESS was never set up there. */
export async function getDessSettings(
  vrm: VrmClient,
  idSite: number,
  signal?: AbortSignal
): Promise<DessSettings | null> {
  try {
    const { data } = await vrm.getJson(
      { route: "installations.dynamicEssSettings", params: { idSite }, signal },
      DessSettingsResponse
    );
    return data;
  } catch (error) {
    if (isNoDessSettings(error)) return null;
    throw error;
  }
}

/** GET /installations/{idSite}/vehicle-dess-settings. Shape: test/fixtures/dess/vehicle.json. */
export const VehicleDessResponse = z.object({ success: z.literal(true), records: DessVehicle });

export async function getVehicleDessSettings(
  vrm: VrmClient,
  idSite: number,
  idVehicle: string,
  signal?: AbortSignal
): Promise<DessVehicle> {
  const { data } = await vrm.getJson(
    { route: "installations.vehicleDessSettings", params: { idSite }, query: { idVehicle }, signal },
    VehicleDessResponse
  );
  return data.records;
}

export const RESET_TYPES = ["solar", "consumption"] as const;
export type ResetType = (typeof RESET_TYPES)[number];

/** GET /installations/{idSite}/reset-forecasts. Live demo shape: test/fixtures/dess/reset-forecasts.json. */
export const ResetForecastsResponse = z.object({ success: z.literal(true), last_reset: z.number() });

/** Unix time of the last forecast reset; 0 when the forecast was never reset. */
export async function getLastForecastReset(
  vrm: VrmClient,
  idSite: number,
  resetType: ResetType,
  signal?: AbortSignal
): Promise<number> {
  const { data } = await vrm.getJson(
    { route: "installations.resetForecasts", params: { idSite }, query: { resetType }, signal },
    ResetForecastsResponse
  );
  return data.last_reset;
}
