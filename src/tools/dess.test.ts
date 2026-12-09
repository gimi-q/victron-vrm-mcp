/**
 * Dynamic ESS tools through a real MCP client against the fake VRM: contract tests on fixtures
 * with provenance, the not-configured state, site-local times, VIN privacy, the error matrix and
 * the site allowlist.
 */
import { describe, expect, it } from "vitest";
import { callError, callOk, callTool, ERROR_CASES, expectSiteRefused } from "../../test/support-c/call-tool.js";
import { loadFixture } from "../../test/support/fixtures.js";
import { registrationHost } from "../../test/support/host.js";
import { register } from "./dess.js";
import type { ToolCall } from "../../test/support-c/call-tool.js";
import { structuredOf } from "../../test/support/tool-error.js";

/** retryable per error code (src/vrm/errors.ts defaults; no tool here overrides them). */
const RETRYABLE: Readonly<Record<string, boolean>> = {
  auth: false,
  forbidden: false,
  not_found: false,
  rate_limited: true,
  upstream_unavailable: true,
  api_error: false
};

/** Input-schema rejections come from the SDK: text only, no structuredContent. */
function expectInputError(call: ToolCall, tool: string, detail: string): void {
  expect(call.result.isError).toBe(true);
  expect(structuredOf(call.result)).toBeUndefined();
  expect((call.result.content as { text: string }[])[0]?.text).toBe(
    `Input validation error: Invalid arguments for tool ${tool}: ${detail}`
  );
  expect(call.server.fake.requests).toHaveLength(0);
}

const DESS = loadFixture("dess", "dynamic-ess");
const SETTINGS = loadFixture("dess", "settings");
const SETTINGS_NONE = loadFixture("dess", "settings-none");
const VEHICLE = loadFixture("dess", "vehicle");
const RESET = loadFixture("dess", "reset-forecasts");
const SITE = 151734;
const path = (leaf: string) => `/installations/${SITE}/${leaf}`;
const VIN = "WVWZZZ00000000000";
const HAND_OFF_AMS = "2026-12-08T08:00:00+01:00";

describe("vrm_get_dynamic_ess", () => {
  it("returns scheduler inputs in the site's own zone, without the VIN (contract test)", async () => {
    expect(DESS.provenance.kind).toBe("spec-example");
    const { structured, server, result } = await callOk(
      "vrm_get_dynamic_ess",
      { idSite: SITE, start: 1_796_644_800_000 },
      (fake) => fake.on("GET", path("dynamic-ess"), { json: DESS.body })
    );
    expect(Object.fromEntries(server.fake.requestsTo(path("dynamic-ess"))[0]?.query ?? [])).toEqual({
      start: "1796644800"
    });
    expect(structured.data).toEqual({
      idSite: SITE,
      timeZone: "Europe/Amsterdam",
      currency: "EUR",
      minSocPercent: 20,
      lastHourConsumptionKwh: 0.84,
      lastHourSolarKwh: 1.92,
      vehicles: [
        {
          idVehicle: "veh-1",
          name: null,
          instance: 40,
          pluggedIn: true,
          socPercent: 54.5,
          targetSocPercent: 90,
          defaultTargetSocPercent: 80,
          targetSocEditable: false,
          handOffTime: "07:00",
          handOffAt: HAND_OFF_AMS,
          customSchedule: true,
          optimalCharging: true,
          batteryCapacityKwh: 77,
          maxChargeRateKw: 11,
          minChargeRateKw: null
        }
      ],
      sessions: [
        {
          evcsInstance: "41",
          evInstance: "40",
          socPercent: 54.5,
          targetSocPercent: 90,
          handOffAt: HAND_OFF_AMS,
          batteryCapacityKwh: 77,
          maxChargeRateKw: 11
        },
        {
          evcsInstance: "42",
          evInstance: null,
          socPercent: null,
          targetSocPercent: null,
          handOffAt: null,
          batteryCapacityKwh: null,
          maxChargeRateKw: null
        }
      ]
    });
    expect(JSON.stringify(result)).not.toContain(VIN);
  });

  it("sends no start by default and refuses an implausible one", async () => {
    const ok = await callOk("vrm_get_dynamic_ess", { idSite: SITE }, (fake) =>
      fake.on("GET", path("dynamic-ess"), { json: { success: true, data: {} } })
    );
    expect([...(ok.server.fake.requestsTo(path("dynamic-ess"))[0]?.query.keys() ?? [])]).toEqual([]);
    expect(ok.structured.data).toEqual({
      idSite: SITE,
      timeZone: "UTC",
      currency: null,
      minSocPercent: null,
      lastHourConsumptionKwh: null,
      lastHourSolarKwh: null,
      vehicles: [],
      sessions: []
    });

    const bad = await callTool("vrm_get_dynamic_ess", { idSite: SITE, start: 12 });
    expect(bad.structured.error).toEqual({
      code: "bad_request",
      message: "Invalid start",
      why: "12 is not a Unix time between 2000 and 2100 (seconds or milliseconds)",
      retryable: false,
      hint: "Fix the parameter named in the message and call the tool again."
    });
    expect(bad.server.fake.requests).toHaveLength(0);
  });

  // Regression WS2 F5: VRM's 400 for a site without DESS came back as "fix the parameter".
  it("says Dynamic ESS is not set up when VRM answers 400 No ESS settings found", async () => {
    const call = await callTool("vrm_get_dynamic_ess", { idSite: SITE }, (fake) =>
      fake.on("GET", path("dynamic-ess"), {
        status: 400,
        json: { success: false, errors: "No ESS settings found for this installation." }
      })
    );
    expect(call.structured.error).toMatchObject({
      code: "not_found",
      message: "Dynamic ESS is not set up on this site",
      why: "No ESS settings found for this installation.",
      retryable: false,
      hint: "Nothing to read until Dynamic ESS is configured in VRM; vrm_get_dynamic_ess_settings then reports configured:true."
    });
    // Any other 400 stays a bad request.
    const other = await callTool("vrm_get_dynamic_ess", { idSite: SITE }, (fake) =>
      fake.on("GET", path("dynamic-ess"), { status: 400, json: { success: false, errors: "Invalid start" } })
    );
    expect(other.structured.error).toMatchObject({ code: "bad_request", why: "Invalid start" });
    const bare = await callTool("vrm_get_dynamic_ess", { idSite: SITE }, (fake) =>
      fake.on("GET", path("dynamic-ess"), { status: 400, json: {} })
    );
    expect(bare.structured.error).toMatchObject({ code: "bad_request" });
  });

  it("uses the timeZone input when VRM does not name the site's zone", async () => {
    const body = DESS.body as { data: Record<string, unknown> };
    const withoutZone = { ...body, data: { ...body.data, timezone: null } };
    const { structured } = await callOk("vrm_get_dynamic_ess", { idSite: SITE, timeZone: "Asia/Tokyo" }, (fake) =>
      fake.on("GET", path("dynamic-ess"), { json: withoutZone })
    );
    expect(structured.data.timeZone).toBe("Asia/Tokyo");
    // 1796713200 is 2026-12-08T07:00:00Z, 16:00 in Tokyo.
    expect(structured.data.vehicles[0].handOffAt).toBe("2026-12-08T16:00:00+09:00");
    expect(structured.data.sessions[0].handOffAt).toBe("2026-12-08T16:00:00+09:00");
  });

  it.each(ERROR_CASES)("maps VRM $label to $code", async (errorCase) => {
    const error = await callError("vrm_get_dynamic_ess", { idSite: SITE }, path("dynamic-ess"), errorCase);
    expect(error.retryable).toBe(RETRYABLE[errorCase.code]);
  });

  it("refuses a site outside VRM_ALLOWED_SITES", async () => {
    await expectSiteRefused("vrm_get_dynamic_ess", { idSite: SITE });
  });
});

describe("vrm_get_dynamic_ess_settings", () => {
  it("returns the configuration with price slots and vehicle ids, without VINs (contract test)", async () => {
    expect(SETTINGS.provenance.kind).toBe("spec-example");
    const { structured, result } = await callOk("vrm_get_dynamic_ess_settings", { idSite: SITE }, (fake) =>
      fake.on("GET", path("dynamic-ess-settings"), { json: SETTINGS.body })
    );
    const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri"];
    expect(structured.data).toEqual({
      idSite: SITE,
      configured: true,
      enabled: true,
      batteryCapacityKwh: 10,
      batteryCostPerKwh: 0.02,
      chargePowerKw: 10,
      dischargePowerKw: 10,
      maxPowerFromGridKw: 10,
      maxPowerToGridKw: 10,
      gridRestriction: "unrestricted",
      canSellToGrid: true,
      dynamicBuyPrices: false,
      dynamicSellPrices: true,
      buyPriceFormula: null,
      sellPriceFormula: "1.21*p+0.04",
      fixedPrices: [
        { side: "buy", days: weekdays, from: "00:00", to: "05:00", price: 0.41 },
        { side: "buy", days: weekdays, from: "05:00", to: "24:00", price: 0.3 }
      ],
      vehicleIds: ["veh-1"],
      greenMode: false,
      periodicFullCharge: true,
      fullChargeHours: 2,
      fullChargeEveryDays: 14
    });
    expect(JSON.stringify(result)).not.toContain(VIN);
  });

  it("reports a site without Dynamic ESS as configured:false, not an error", async () => {
    expect(SETTINGS_NONE.provenance.kind).toBe("demo-live");
    const { structured } = await callOk("vrm_get_dynamic_ess_settings", { idSite: SITE }, (fake) =>
      fake.on("GET", path("dynamic-ess-settings"), { json: SETTINGS_NONE.body })
    );
    expect(structured.data).toEqual({
      idSite: SITE,
      configured: false,
      enabled: null,
      batteryCapacityKwh: null,
      batteryCostPerKwh: null,
      chargePowerKw: null,
      dischargePowerKw: null,
      maxPowerFromGridKw: null,
      maxPowerToGridKw: null,
      gridRestriction: null,
      canSellToGrid: null,
      dynamicBuyPrices: null,
      dynamicSellPrices: null,
      buyPriceFormula: null,
      sellPriceFormula: null,
      fixedPrices: [],
      greenMode: null,
      periodicFullCharge: null,
      fullChargeHours: null,
      fullChargeEveryDays: null,
      vehicleIds: []
    });
  });

  it.each(ERROR_CASES)("maps VRM $label to $code", async (errorCase) => {
    const error = await callError(
      "vrm_get_dynamic_ess_settings",
      { idSite: SITE },
      path("dynamic-ess-settings"),
      errorCase
    );
    expect(error.retryable).toBe(RETRYABLE[errorCase.code]);
  });

  it("refuses a site outside VRM_ALLOWED_SITES", async () => {
    await expectSiteRefused("vrm_get_dynamic_ess_settings", { idSite: SITE });
  });
});

describe("vrm_get_vehicle_dess_settings", () => {
  it("returns one vehicle's settings (contract test)", async () => {
    expect(VEHICLE.provenance.kind).toBe("spec-example");
    const { structured, server } = await callOk(
      "vrm_get_vehicle_dess_settings",
      { idSite: SITE, idVehicle: "veh-1" },
      (fake) => fake.on("GET", path("vehicle-dess-settings"), { json: VEHICLE.body })
    );
    expect(Object.fromEntries(server.fake.requestsTo(path("vehicle-dess-settings"))[0]?.query ?? [])).toEqual({
      idVehicle: "veh-1"
    });
    expect(structured.data).toEqual({
      idSite: SITE,
      timeZone: "UTC",
      vehicle: {
        idVehicle: "veh-1",
        name: null,
        instance: null,
        pluggedIn: null,
        socPercent: null,
        targetSocPercent: 80,
        defaultTargetSocPercent: 80,
        targetSocEditable: true,
        handOffTime: "07:00",
        handOffAt: null,
        customSchedule: null,
        optimalCharging: true,
        batteryCapacityKwh: null,
        maxChargeRateKw: 11,
        minChargeRateKw: 6.9
      }
    });
  });

  it("points back to the vehicle list on 404", async () => {
    const call = await callTool("vrm_get_vehicle_dess_settings", { idSite: SITE, idVehicle: "nope" }, (fake) =>
      fake.on("GET", path("vehicle-dess-settings"), { status: 404, json: { success: false, errors: "Not found" } })
    );
    expect(call.structured.error).toMatchObject({
      code: "not_found",
      retryable: false,
      hint: "No settings for this vehicle; check idVehicle.",
      nextTool: "vrm_get_dynamic_ess"
    });
  });

  it("shows the vehicle's times in the timeZone input", async () => {
    const { structured } = await callOk(
      "vrm_get_vehicle_dess_settings",
      { idSite: SITE, idVehicle: "veh-1", timeZone: "Europe/Amsterdam" },
      (fake) => fake.on("GET", path("vehicle-dess-settings"), { json: VEHICLE.body })
    );
    expect(structured.data.timeZone).toBe("Europe/Amsterdam");
    expect(structured.data.vehicle).toMatchObject({ idVehicle: "veh-1", handOffTime: "07:00", handOffAt: null });
  });

  it.each(ERROR_CASES)("maps VRM $label to $code", async (errorCase) => {
    const error = await callError(
      "vrm_get_vehicle_dess_settings",
      { idSite: SITE, idVehicle: "v" },
      path("vehicle-dess-settings"),
      errorCase
    );
    expect(error.retryable).toBe(RETRYABLE[errorCase.code]);
  });

  it("refuses a site outside VRM_ALLOWED_SITES", async () => {
    await expectSiteRefused("vrm_get_vehicle_dess_settings", { idSite: SITE, idVehicle: "v" });
  });
});

describe("vrm_get_reset_forecasts", () => {
  it("reports a forecast that was never reset (contract test)", async () => {
    expect(RESET.provenance.kind).toBe("demo-live");
    const { structured, server } = await callOk(
      "vrm_get_reset_forecasts",
      { idSite: SITE, resetType: "solar" },
      (fake) => fake.on("GET", path("reset-forecasts"), { json: RESET.body })
    );
    expect(Object.fromEntries(server.fake.requestsTo(path("reset-forecasts"))[0]?.query ?? [])).toEqual({
      resetType: "solar"
    });
    expect(structured.data).toEqual({ idSite: SITE, resetType: "solar", timeZone: "UTC", lastReset: null });
  });

  it("returns the reset time in the site's zone", async () => {
    const { structured } = await callOk(
      "vrm_get_reset_forecasts",
      { idSite: SITE, resetType: "consumption", timeZone: "Australia/Lord_Howe" },
      (fake) => fake.on("GET", path("reset-forecasts"), { json: { success: true, last_reset: 1_796_644_800 } })
    );
    expect(structured.data.lastReset).toEqual("2026-12-07T23:00:00+11:00");
    expect(structured.data.timeZone).toBe("Australia/Lord_Howe");
  });

  it("rejects a reset type VRM does not know at the input schema", async () => {
    expectInputError(
      await callTool("vrm_get_reset_forecasts", { idSite: SITE, resetType: "battery" }),
      "vrm_get_reset_forecasts",
      'resetType: Invalid option: expected one of "solar"|"consumption"'
    );
  });

  it.each(ERROR_CASES)("maps VRM $label to $code", async (errorCase) => {
    const error = await callError(
      "vrm_get_reset_forecasts",
      { idSite: SITE, resetType: "solar" },
      path("reset-forecasts"),
      errorCase
    );
    expect(error.retryable).toBe(RETRYABLE[errorCase.code]);
  });

  it("refuses a site outside VRM_ALLOWED_SITES", async () => {
    await expectSiteRefused("vrm_get_reset_forecasts", { idSite: SITE, resetType: "solar" });
  });
});

describe("dess domain", () => {
  it("registers four typed tools in the dess toolset, with no legacy tool left", () => {
    const host = registrationHost();
    register(host);
    expect(host.queued.map((tool) => [tool.name, tool.toolset])).toEqual([
      ["vrm_get_dynamic_ess", "dess"],
      ["vrm_get_dynamic_ess_settings", "dess"],
      ["vrm_get_vehicle_dess_settings", "dess"],
      ["vrm_get_reset_forecasts", "dess"]
    ]);
    for (const tool of host.queued) expect(tool.output.shape).not.toHaveProperty("endpoint");
  });
});
