/**
 * Dynamic ESS DTOs.
 *
 * Units: power in kW and energy in kWh as VRM configures them (field suffixes Kw, Kwh), state of
 * charge in percent, prices per kWh in the site currency. Times of day (handOffTime, price slot
 * from/to) are site-local wall-clock "HH:MM" strings; instants are site-local ISO 8601 with offset
 * and each result names its zone in `timeZone`. Price slot days are 0 = Monday in VRM and are
 * returned as names (Mon..Sun).
 *
 * Vehicle identification numbers (VIN) are never returned; idVehicle is the handle.
 *
 * Runtime-agnostic: no Node imports.
 */
import * as z from "zod";
import { isValidTimeZone, localIsoOrNull } from "../time.js";
import { finiteOrNull, percentOrNull } from "../units.js";
import { LocalTimeDto } from "./vrm-fields.js";
import type {
  DessConfiguration,
  DessSession,
  DessSettings,
  DessVehicle,
  DynamicEssData,
  PriceSchedule,
  ResetType
} from "../vrm/endpoints/dess.js";

const boolOrNull = (value: boolean | number | null | undefined): boolean | null =>
  value === null || value === undefined ? null : value === true || value === 1;
const numOrNull = (value: number | null | undefined): number | null => finiteOrNull(value);
const textOrNull = (value: string | null | undefined): string | null =>
  value === null || value === undefined || value.trim() === "" ? null : value.trim();
/** "7:00" -> "07:00"; "24:00" (end of day) is kept; anything else that is not HH:MM becomes null. */
export function clockTimeOrNull(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (text === "24:00") return text;
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(text);
  return match === null ? null : `${(match[1] as string).padStart(2, "0")}:${match[2] as string}`;
}

export const DessVehicleDto = z.object({
  idVehicle: z.string(),
  name: z.string().nullable(),
  instance: z.int().nullable(),
  pluggedIn: z.boolean().nullable(),
  socPercent: z.number().nullable(),
  targetSocPercent: z.number().nullable().describe("In force now"),
  defaultTargetSocPercent: z.number().nullable(),
  targetSocEditable: z.boolean().nullable().describe("False if set in the car app"),
  handOffTime: z.string().nullable().describe("Default ready-by, local HH:MM"),
  handOffAt: LocalTimeDto.describe("Ready-by in force now"),
  customSchedule: z.boolean().nullable(),
  optimalCharging: z.boolean().nullable(),
  batteryCapacityKwh: z.number().nullable(),
  maxChargeRateKw: z.number().nullable(),
  minChargeRateKw: z.number().nullable()
});
export type DessVehicleDto = z.infer<typeof DessVehicleDto>;

export function toDessVehicleDto(vehicle: DessVehicle, timeZone: string): DessVehicleDto {
  const stored = vehicle.dessSettings;
  const defaultTarget = vehicle.defaults?.targetSOC ?? vehicle.targetSOC ?? stored?.targetSOC;
  return {
    idVehicle: vehicle.idVehicle,
    name: textOrNull(vehicle.customName) ?? textOrNull(vehicle.name),
    instance: vehicle.instance ?? null,
    pluggedIn: boolOrNull(vehicle.isPluggedIn),
    socPercent: percentOrNull(vehicle.currentSoc),
    targetSocPercent: percentOrNull(vehicle.effective?.targetSoc ?? defaultTarget),
    defaultTargetSocPercent: percentOrNull(defaultTarget),
    targetSocEditable: boolOrNull(vehicle.effective?.isTargetSocEditable),
    handOffTime: clockTimeOrNull(vehicle.defaults?.handOffTime ?? vehicle.handOffTime ?? stored?.handOffTime),
    handOffAt: localIsoOrNull(vehicle.effective?.handOffTimestamp, timeZone),
    customSchedule: boolOrNull(vehicle.effective?.hasCustomSchedule),
    optimalCharging: boolOrNull(vehicle.optimalChargingEnabled ?? stored?.optimalChargingEnabled),
    batteryCapacityKwh: numOrNull(
      vehicle.customBatteryCapacity ?? stored?.customBatteryCapacity ?? vehicle.batteryCapacity
    ),
    maxChargeRateKw: numOrNull(vehicle.customMaxChargeRate ?? stored?.customMaxChargeRate ?? vehicle.maxChargeRate),
    minChargeRateKw: numOrNull(vehicle.customMinChargeRate)
  };
}

// ---------------------------------------------------------------------------------------------
// Scheduler inputs (GET dynamic-ess)
// ---------------------------------------------------------------------------------------------

export const DessSessionDto = z.object({
  evcsInstance: z.string().nullable(),
  evInstance: z.string().nullable().describe("null until matched"),
  socPercent: z.number().nullable(),
  targetSocPercent: z.number().nullable(),
  handOffAt: LocalTimeDto,
  batteryCapacityKwh: z.number().nullable(),
  maxChargeRateKw: z.number().nullable()
});
export type DessSessionDto = z.infer<typeof DessSessionDto>;

export const DynamicEssDto = z.object({
  idSite: z.int(),
  timeZone: z.string(),
  currency: z.string().nullable(),
  minSocPercent: z.number().nullable().describe("ESS minimum"),
  lastHourConsumptionKwh: z.number().nullable(),
  lastHourSolarKwh: z.number().nullable(),
  vehicles: z.array(DessVehicleDto),
  sessions: z.array(DessSessionDto).describe("Active EV charging")
});
export type DynamicEssDto = z.infer<typeof DynamicEssDto>;

const idText = (value: string | number | null | undefined): string | null =>
  value === null || value === undefined ? null : textOrNull(String(value));

export function toDessSessionDto(session: DessSession, timeZone: string): DessSessionDto {
  return {
    evcsInstance: idText(session.evcsInstance),
    evInstance: idText(session.evInstance),
    socPercent: percentOrNull(session.currentSoC),
    targetSocPercent: percentOrNull(session.targetSoC),
    handOffAt: localIsoOrNull(session.handoffTimestamp, timeZone),
    batteryCapacityKwh: numOrNull(session.batteryCapacity),
    maxChargeRateKw: numOrNull(session.maxChargeRate)
  };
}

/** The site's own zone when VRM sends a valid one, else the caller's fallback. */
export function siteTimeZone(reported: string | null | undefined, fallback: string): string {
  return typeof reported === "string" && isValidTimeZone(reported) ? reported : fallback;
}

export function toDynamicEssDto(raw: DynamicEssData, idSite: number, fallbackTimeZone: string): DynamicEssDto {
  const timeZone = siteTimeZone(raw.timezone, fallbackTimeZone);
  return {
    idSite,
    timeZone,
    currency: textOrNull(raw.currency),
    minSocPercent: percentOrNull(raw.historicalData?.essMinSoc),
    lastHourConsumptionKwh: numOrNull(raw.historicalData?.lastHourConsumption),
    lastHourSolarKwh: numOrNull(raw.historicalData?.lastHourProduction),
    vehicles: (raw.vehicles ?? []).map((vehicle) => toDessVehicleDto(vehicle, timeZone)),
    sessions: (raw.evChargingSessions ?? []).map((session) => toDessSessionDto(session, timeZone))
  };
}

// ---------------------------------------------------------------------------------------------
// Configuration (GET dynamic-ess-settings)
// ---------------------------------------------------------------------------------------------

export const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

export const PriceSlotDto = z.object({
  side: z.enum(["buy", "sell"]),
  days: z.array(z.string()),
  from: z.string(),
  to: z.string(),
  price: z.number().nullable()
});
export type PriceSlotDto = z.infer<typeof PriceSlotDto>;

export function toPriceSlots(side: PriceSlotDto["side"], schedule: PriceSchedule): PriceSlotDto[] {
  return (schedule ?? []).flatMap((group) => {
    const days = group.days.flatMap((day) => {
      const name = WEEKDAYS[day];
      return name === undefined ? [] : [name];
    });
    return group.schedule.map((slot) => ({
      side,
      days,
      from: clockTimeOrNull(slot.from) ?? slot.from,
      to: clockTimeOrNull(slot.to) ?? slot.to,
      price: finiteOrNull(slot.price)
    }));
  });
}

export const DessSettingsDto = z.object({
  idSite: z.int(),
  configured: z.boolean().describe("False if DESS was never set up"),
  enabled: z.boolean().nullable(),
  batteryCapacityKwh: z.number().nullable(),
  batteryCostPerKwh: z.number().nullable(),
  chargePowerKw: z.number().nullable(),
  dischargePowerKw: z.number().nullable(),
  maxPowerFromGridKw: z.number().nullable(),
  maxPowerToGridKw: z.number().nullable(),
  gridRestriction: z.string().nullable().describe("unrestricted, noExport or noImport"),
  canSellToGrid: z.boolean().nullable(),
  dynamicBuyPrices: z.boolean().nullable(),
  dynamicSellPrices: z.boolean().nullable(),
  buyPriceFormula: z.string().nullable().describe("p = market price"),
  sellPriceFormula: z.string().nullable(),
  fixedPrices: z
    .array(PriceSlotDto)
    .describe("days Mon..Sun; from (inclusive) and to are local HH:MM; price per kWh in site currency"),
  greenMode: z.boolean().nullable(),
  periodicFullCharge: z.boolean().nullable(),
  fullChargeHours: z.number().nullable(),
  fullChargeEveryDays: z.number().nullable(),
  vehicleIds: z.array(z.string()).describe("For vrm_get_vehicle_dess_settings")
});
export type DessSettingsDto = z.infer<typeof DessSettingsDto>;

function configurationFields(config: DessConfiguration | undefined) {
  return {
    enabled: boolOrNull(config?.isOn),
    batteryCapacityKwh: numOrNull(config?.batteryCapacity),
    batteryCostPerKwh: numOrNull(config?.batteryCosts),
    chargePowerKw: numOrNull(config?.chargePower),
    dischargePowerKw: numOrNull(config?.dischargePower),
    maxPowerFromGridKw: numOrNull(config?.maxPowerFromGrid),
    maxPowerToGridKw: numOrNull(config?.maxPowerToGrid),
    gridRestriction: textOrNull(config?.batteryFlowRestriction),
    canSellToGrid: boolOrNull(config?.gridSell),
    dynamicBuyPrices: boolOrNull(config?.buyPriceType),
    dynamicSellPrices: boolOrNull(config?.sellPriceType),
    buyPriceFormula: textOrNull(config?.buyPriceFormula),
    sellPriceFormula: textOrNull(config?.sellPriceFormula),
    fixedPrices: [...toPriceSlots("buy", config?.buyPriceSchedule), ...toPriceSlots("sell", config?.sellPriceSchedule)],
    greenMode: boolOrNull(config?.isGreenModeOn),
    periodicFullCharge: boolOrNull(config?.isPeriodicFullChargeOn),
    fullChargeHours: numOrNull(config?.periodicFullChargeDuration),
    fullChargeEveryDays: numOrNull(config?.periodicFullChargeInterval)
  };
}

export function toDessSettingsDto(raw: DessSettings | null, idSite: number): DessSettingsDto {
  return {
    idSite,
    configured: raw !== null,
    ...configurationFields(raw?.data),
    vehicleIds: (raw?.vehicle_data ?? []).map((vehicle) => vehicle.idVehicle)
  };
}

// ---------------------------------------------------------------------------------------------
// Vehicle settings and forecast reset
// ---------------------------------------------------------------------------------------------

export const VehicleDessDto = z.object({ idSite: z.int(), timeZone: z.string(), vehicle: DessVehicleDto });
export type VehicleDessDto = z.infer<typeof VehicleDessDto>;

export function toVehicleDessDto(raw: DessVehicle, idSite: number, timeZone: string): VehicleDessDto {
  return { idSite, timeZone, vehicle: toDessVehicleDto(raw, timeZone) };
}

export const ForecastResetDto = z.object({
  idSite: z.int(),
  resetType: z.string(),
  timeZone: z.string(),
  lastReset: LocalTimeDto.describe("null if never reset")
});
export type ForecastResetDto = z.infer<typeof ForecastResetDto>;

export function toForecastResetDto(
  lastReset: number,
  options: { readonly idSite: number; readonly resetType: ResetType; readonly timeZone: string }
): ForecastResetDto {
  // 0 ("never") and other implausible values come back as null.
  return {
    idSite: options.idSite,
    resetType: options.resetType,
    timeZone: options.timeZone,
    lastReset: localIsoOrNull(lastReset, options.timeZone)
  };
}
