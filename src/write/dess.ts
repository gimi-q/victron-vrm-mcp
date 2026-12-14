/**
 * Dynamic ESS settings write (ADR-012, high risk): it changes when the battery charges and
 * discharges and how the site buys from and sells to the grid. The spec (DynamicEssSettingsCommand
 * .yaml) documents one POST that takes the whole configuration with eleven required fields, so the
 * tool reads the current configuration and sends every documented field back unchanged except the
 * ones being changed. It never creates a configuration: Dynamic ESS must be set up in the portal.
 */
import * as z from "zod";
import { SiteIdInput } from "../dto/vrm-fields.js";
import { VrmError } from "../vrm/errors.js";
import { isNoDessSettings } from "../vrm/endpoints/dess.js";
import type { VrmClient } from "../vrm/http.js";
import { APPROVAL_NOTE } from "./gate.js";
import type { Scalar, Values, WriteToolDef } from "./gate.js";

export const FLOW_RESTRICTIONS = ["unrestricted", "noExport", "noImport"] as const;

/** Every field of DynamicEssConfiguration in the spec; only these are ever sent. */
export const DOCUMENTED_FIELDS = [
  "batteryCapacity",
  "batteryCosts",
  "batteryFlowRestriction",
  "batteryPrice",
  "buyEnergyProviderId",
  "buyPriceFormula",
  "buyPriceSchedule",
  "buyPriceType",
  "chargePower",
  "dischargePower",
  "gridSell",
  "idBiddingZone",
  "isDessSocDifferent",
  "isGreenModeOn",
  "isOn",
  "maxPowerFromGrid",
  "maxPowerToGrid",
  "sellEnergyProviderId",
  "sellPriceSchedule",
  "sellPriceFormula",
  "sellPriceType",
  "isPeriodicFullChargeOn",
  "periodicFullChargeDuration",
  "periodicFullChargeInterval"
] as const;

/** Required by the spec in every POST. */
export const REQUIRED_FIELDS = [
  "batteryCapacity",
  "batteryCosts",
  "batteryFlowRestriction",
  "buyPriceType",
  "chargePower",
  "dischargePower",
  "gridSell",
  "isOn",
  "maxPowerFromGrid",
  "maxPowerToGrid",
  "sellPriceType"
] as const;

const kw = (what: string) => z.number().min(0).max(1000).optional().describe(`${what}, kW (0 to 1000)`);

const DessInput = z.strictObject({
  idSite: SiteIdInput,
  isOn: z.boolean().optional().describe("Dynamic ESS on or off"),
  batteryFlowRestriction: z.enum(FLOW_RESTRICTIONS).optional().describe("Grid charging/discharging limit"),
  gridSell: z.boolean().optional().describe("May sell to the grid"),
  chargePower: kw("Max battery charge"),
  dischargePower: kw("Max battery discharge"),
  maxPowerFromGrid: kw("Max grid import"),
  maxPowerToGrid: kw("Max grid export"),
  batteryCapacity: z.number().min(0.1).max(10_000).optional().describe("Battery capacity, kWh"),
  batteryCosts: z.number().min(0).max(10).optional().describe("Cycle cost per kWh, currency units")
});
type DessArgs = z.output<typeof DessInput>;

/** The fields this tool may change, in input order. */
export const DESS_SETTINGS = [
  "isOn",
  "batteryFlowRestriction",
  "gridSell",
  "chargePower",
  "dischargePower",
  "maxPowerFromGrid",
  "maxPowerToGrid",
  "batteryCapacity",
  "batteryCosts"
] as const;
type DessSetting = (typeof DESS_SETTINGS)[number];

const Config = z.record(z.string(), z.unknown());
type Config = z.infer<typeof Config>;
const DessResponse = z.object({ success: z.literal(true), data: Config });

async function readConfig(args: { readonly idSite: number }, vrm: VrmClient, signal: AbortSignal | undefined) {
  try {
    const { data } = await vrm.getJson(
      { route: "installations.dynamicEssSettings", params: { idSite: args.idSite }, signal },
      DessResponse
    );
    return data.data;
  } catch (error) {
    if (isNoDessSettings(error)) return null;
    throw error;
  }
}

const asFlag = (value: unknown): boolean | null =>
  typeof value === "boolean" ? value : typeof value === "number" ? value !== 0 : null;
const asNumber = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

export function observeDess(config: Config | null): Values {
  const value = (field: string): unknown => config?.[field];
  const flow = value("batteryFlowRestriction");
  return {
    isOn: asFlag(value("isOn")),
    batteryFlowRestriction: typeof flow === "string" ? flow : null,
    gridSell: asFlag(value("gridSell")),
    chargePower: asNumber(value("chargePower")),
    dischargePower: asNumber(value("dischargePower")),
    maxPowerFromGrid: asNumber(value("maxPowerFromGrid")),
    maxPowerToGrid: asNumber(value("maxPowerToGrid")),
    batteryCapacity: asNumber(value("batteryCapacity")),
    batteryCosts: asNumber(value("batteryCosts"))
  };
}

/** What a changed value does to the system, in plain words, for the human who approves it. */
export function effectOf(field: DessSetting, value: Scalar): string {
  switch (field) {
    case "isOn":
      return value === true
        ? "Dynamic ESS takes over: VRM plans when the battery charges and discharges and when the site buys from or sells to the grid, from prices and forecasts."
        : "Dynamic ESS stops: no more price-based charging, discharging or selling; the system falls back to its normal ESS behaviour.";
    case "batteryFlowRestriction":
      return value === "noExport"
        ? "The battery will no longer discharge to the grid."
        : value === "noImport"
          ? "The battery will no longer charge from the grid."
          : "The battery may charge from and discharge to the grid again.";
    case "gridSell":
      return value === true
        ? "Dynamic ESS may sell energy to the grid when prices make it worthwhile."
        : "Dynamic ESS will not plan to sell energy to the grid.";
    case "chargePower":
      return `Battery charging is planned at no more than ${String(value)} kW.`;
    case "dischargePower":
      return `Battery discharging is planned at no more than ${String(value)} kW.`;
    case "maxPowerFromGrid":
      return `Power drawn from the grid is planned at no more than ${String(value)} kW.`;
    case "maxPowerToGrid":
      return `Power fed into the grid is planned at no more than ${String(value)} kW.`;
    case "batteryCapacity":
      return `Schedules assume a ${String(value)} kWh battery; a wrong capacity makes the state-of-charge plan wrong.`;
    case "batteryCosts":
      return `Each kWh cycled through the battery is valued at ${String(value)}; a higher cost makes Dynamic ESS cycle it less.`;
  }
}

function encode(field: DessSetting, value: Scalar): unknown {
  return field === "gridSell" ? (value === true ? 1 : 0) : value;
}

export const updateDessSettingsTool: WriteToolDef<typeof DessInput, Config | null> = {
  name: "vrm_update_dynamic_ess_settings",
  title: "Update Dynamic ESS settings (high risk)",
  description: `Update a site's Dynamic ESS configuration: on/off, grid charge/discharge restriction, selling to the grid, power limits (kW), battery capacity (kWh) and cycle cost. HIGH RISK: changes how the battery and grid are used; the approval lists the effects. Fields left out keep their value. ${APPROVAL_NOTE}`,
  destructive: true,
  idempotent: true,
  risk: "high",
  input: DessInput,
  readTool: "vrm_get_dynamic_ess_settings",
  fields: {
    isOn: { label: "Dynamic ESS" },
    batteryFlowRestriction: { label: "Grid charge/discharge restriction" },
    gridSell: { label: "Sell to grid" },
    chargePower: { label: "Max battery charge power", unit: "kW" },
    dischargePower: { label: "Max battery discharge power", unit: "kW" },
    maxPowerFromGrid: { label: "Max power from grid", unit: "kW" },
    maxPowerToGrid: { label: "Max power to grid", unit: "kW" },
    batteryCapacity: { label: "Battery capacity", unit: "kWh" },
    batteryCosts: { label: "Battery cycle cost per kWh" }
  },
  read: readConfig,
  observe: (_args, config) => observeDess(config),
  plan: (args: DessArgs, config, current) => {
    if (config === null) {
      throw new VrmError("not_found", {
        what: "Dynamic ESS is not set up on this site",
        hint: "Nothing was written. Set it up once in the VRM portal; this tool only changes an existing configuration."
      });
    }
    const missing = REQUIRED_FIELDS.filter((field) => config[field] === undefined || config[field] === null);
    if (missing.length > 0) {
      throw new VrmError("invalid_response", {
        what: "The current Dynamic ESS configuration is incomplete",
        why: `VRM did not return ${missing.join(", ")}, which every update must send`,
        hint: "Nothing was written. Save the configuration once in the VRM portal, then try again."
      });
    }
    const desired: Record<string, Scalar> = {};
    for (const field of DESS_SETTINGS) if (args[field] !== undefined) desired[field] = args[field];
    const body: Record<string, unknown> = Object.fromEntries(
      DOCUMENTED_FIELDS.filter((field) => config[field] !== undefined).map((field) => [field, config[field]])
    );
    const effects: string[] = [];
    for (const field of DESS_SETTINGS) {
      const value = desired[field];
      if (value === undefined) continue;
      body[field] = encode(field, value);
      if ((current[field] ?? null) !== value) effects.push(effectOf(field, value));
    }
    return {
      action: "update its Dynamic ESS configuration",
      desired,
      request: { route: "write.dessSettings", body },
      effects
    };
  }
};
