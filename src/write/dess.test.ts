import { describe, expect, it } from "vitest";
import type * as z from "zod";
import { loadFixture } from "../../test/support/fixtures.js";
import { VrmError } from "../vrm/errors.js";
import {
  DESS_SETTINGS,
  DOCUMENTED_FIELDS,
  FLOW_RESTRICTIONS,
  REQUIRED_FIELDS,
  effectOf,
  observeDess,
  updateDessSettingsTool
} from "./dess.js";
import type { ToolConfig } from "../registry.js";
import type { VrmClient } from "../vrm/http.js";

const CONFIG: ToolConfig = { maxOutputBytes: 100_000, exposePii: false, locationPrecision: "none" };
const DATA = (loadFixture("dess", "settings").body as { data: Record<string, unknown> }).data;

function plan(args: Record<string, unknown>, config: Record<string, unknown> | null = DATA) {
  return updateDessSettingsTool.plan({ idSite: 1, ...args }, config, observeDess(config), CONFIG);
}

function refusal(run: () => unknown): VrmError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(VrmError);
    return error as VrmError;
  }
  return expect.unreachable("expected a refusal");
}

describe("spec field lists", () => {
  it("match the DynamicEssConfiguration schema of the pinned spec", () => {
    expect(REQUIRED_FIELDS).toHaveLength(11);
    for (const field of REQUIRED_FIELDS) expect(DOCUMENTED_FIELDS).toContain(field);
    for (const field of DESS_SETTINGS) expect(DOCUMENTED_FIELDS).toContain(field);
    expect(DOCUMENTED_FIELDS).toHaveLength(24);
    expect(FLOW_RESTRICTIONS).toEqual(["unrestricted", "noExport", "noImport"]);
  });
});

describe("observeDess", () => {
  it("reads flags given as booleans or numbers, and only finite numbers", () => {
    expect(observeDess(DATA)).toEqual({
      isOn: true,
      batteryFlowRestriction: "unrestricted",
      gridSell: true,
      chargePower: 10,
      dischargePower: 10,
      maxPowerFromGrid: 10,
      maxPowerToGrid: 10,
      batteryCapacity: 10,
      batteryCosts: 0.02
    });
    expect(observeDess({ isOn: 0, gridSell: false, chargePower: "10", batteryFlowRestriction: 3 })).toMatchObject({
      isOn: false,
      gridSell: false,
      chargePower: null,
      batteryFlowRestriction: null
    });
    expect(observeDess({ isOn: "yes", chargePower: Number.NaN })).toMatchObject({ isOn: null, chargePower: null });
    expect(Object.values(observeDess(null))).toEqual(Array.from({ length: 9 }, () => null));
  });
});

describe("effectOf", () => {
  it.each([
    ["isOn", true, /^Dynamic ESS takes over/],
    ["isOn", false, /^Dynamic ESS stops/],
    ["batteryFlowRestriction", "noExport", /^The battery will no longer discharge to the grid\.$/],
    ["batteryFlowRestriction", "noImport", /^The battery will no longer charge from the grid\.$/],
    ["batteryFlowRestriction", "unrestricted", /^The battery may charge from and discharge to the grid again\.$/],
    ["gridSell", true, /^Dynamic ESS may sell energy/],
    ["gridSell", false, /^Dynamic ESS will not plan to sell/],
    ["chargePower", 3, /^Battery charging is planned at no more than 3 kW\.$/],
    ["dischargePower", 4, /^Battery discharging is planned at no more than 4 kW\.$/],
    ["maxPowerFromGrid", 5, /^Power drawn from the grid is planned at no more than 5 kW\.$/],
    ["maxPowerToGrid", 6, /^Power fed into the grid is planned at no more than 6 kW\.$/],
    ["batteryCapacity", 7, /^Schedules assume a 7 kWh battery/],
    ["batteryCosts", 0.05, /^Each kWh cycled through the battery is valued at 0\.05;/]
  ] as const)("%s = %j", (field, value, text) => {
    expect(effectOf(field, value)).toMatch(text);
  });
});

describe("vrm_update_dynamic_ess_settings", () => {
  it("sends every documented field as read, with only the changes replaced and encoded", () => {
    const result = plan({ isOn: false, gridSell: false, batteryFlowRestriction: "noImport", chargePower: 10 });
    expect(result.request).toEqual({
      route: "write.dessSettings",
      body: { ...DATA, isOn: false, gridSell: 0, batteryFlowRestriction: "noImport", chargePower: 10 }
    });
    expect(result.desired).toEqual({
      isOn: false,
      batteryFlowRestriction: "noImport",
      gridSell: false,
      chargePower: 10
    });
    // chargePower is unchanged, so it has no effect line.
    expect(result.effects).toEqual([
      effectOf("isOn", false),
      effectOf("batteryFlowRestriction", "noImport"),
      effectOf("gridSell", false)
    ]);
    expect(result.action).toBe("update its Dynamic ESS configuration");
  });

  it("encodes gridSell as 1 or 0 and leaves fields VRM did not send out", () => {
    const { gridSell: _gridSell, batteryPrice: _price, ...rest } = DATA;
    const body = plan({ gridSell: true }, { ...rest, gridSell: false }).request.body as Record<string, unknown>;
    expect(body.gridSell).toBe(1);
    expect(body).not.toHaveProperty("batteryPrice");
  });

  it("treats a field it could not observe as a change with an effect", () => {
    const result = updateDessSettingsTool.plan({ idSite: 1, isOn: true } as never, DATA, {}, CONFIG);
    expect(result.effects).toEqual([effectOf("isOn", true)]);
  });

  it("never sends a field the spec does not document", () => {
    const body = plan({ isOn: true }, { ...DATA, idSite: 5, secretThing: 1 }).request.body as Record<string, unknown>;
    expect(Object.keys(body).every((key) => (DOCUMENTED_FIELDS as readonly string[]).includes(key))).toBe(true);
  });

  it("refuses when Dynamic ESS was never set up", () => {
    expect(refusal(() => plan({ isOn: true }, null))).toMatchObject({
      code: "not_found",
      what: "Dynamic ESS is not set up on this site",
      hint: "Nothing was written. Set it up once in the VRM portal; this tool only changes an existing configuration."
    });
  });

  it("refuses when VRM's configuration lacks a field every update must send", () => {
    const { buyPriceType: _missing, ...rest } = DATA;
    expect(refusal(() => plan({ isOn: true }, { ...rest, sellPriceType: null }))).toMatchObject({
      code: "invalid_response",
      what: "The current Dynamic ESS configuration is incomplete",
      why: "VRM did not return buyPriceType, sellPriceType, which every update must send"
    });
  });

  it("reads the configuration, null when VRM says DESS has no settings, and rethrows anything else", async () => {
    const vrm = (answer: () => Promise<unknown>): VrmClient => ({
      demo: false,
      request: () => Promise.reject(new Error("unused")),
      getJson: async (_request: unknown, schema: z.ZodType) => ({ data: schema.parse(await answer()) }) as never
    });
    const read = (client: VrmClient) => updateDessSettingsTool.read({ idSite: 1 }, client, undefined);
    expect(await read(vrm(() => Promise.resolve({ success: true, data: DATA })))).toEqual(DATA);
    const none = new VrmError("api_error", { why: "No settings found for this site" });
    expect(await read(vrm(() => Promise.reject(none)))).toBeNull();
    const other = new VrmError("forbidden");
    await expect(read(vrm(() => Promise.reject(other)))).rejects.toBe(other);
  });

  it("is high risk and limits powers to 0 to 1000 kW", () => {
    expect(updateDessSettingsTool).toMatchObject({ risk: "high", destructive: true, idempotent: true });
    const parse = (fields: Record<string, unknown>) =>
      updateDessSettingsTool.input.safeParse({ idSite: 1, ...fields }).success;
    expect(parse({ chargePower: 0, maxPowerToGrid: 1000, batteryCapacity: 0.1, batteryCosts: 10 })).toBe(true);
    for (const bad of [
      { chargePower: -1 },
      { dischargePower: 1001 },
      { batteryCapacity: 0 },
      { batteryCosts: 11 },
      { batteryFlowRestriction: "x" }
    ]) {
      expect(parse(bad), JSON.stringify(bad)).toBe(false);
    }
  });
});
