import { beforeEach, describe, expect, it } from "vitest";
import { loadFixture } from "../../../test/support/fixtures.js";
import { fakeVrmClient, sentQuery } from "../../../test/support-c/vrm.js";
import { VrmError } from "../errors.js";
import {
  DessSettingsResponse,
  getDessSettings,
  getDynamicEss,
  getLastForecastReset,
  getVehicleDessSettings,
  isNoDessSettings
} from "./dess.js";
import type { FakeVrm } from "../../../test/support/fake-vrm.js";
import type { VrmHttp } from "../http.js";

let fake: FakeVrm;
let vrm: VrmHttp;

beforeEach(() => {
  ({ fake, vrm } = fakeVrmClient());
});

describe("getDynamicEss", () => {
  it("sends start when given and returns the data object without the VIN", async () => {
    fake.on("GET", "/installations/42/dynamic-ess", { json: loadFixture("dess", "dynamic-ess").body });
    const data = await getDynamicEss(vrm, 42, 1_796_644_800);
    expect(sentQuery(fake, "/installations/42/dynamic-ess")).toEqual({ start: "1796644800" });
    expect(data.timezone).toBe("Europe/Amsterdam");
    expect(data.vehicles?.[0]).not.toHaveProperty("VIN");
  });

  it("sends no start when none is given", async () => {
    fake.on("GET", "/installations/42/dynamic-ess", { json: { success: true, data: {} } });
    expect(await getDynamicEss(vrm, 42, undefined)).toEqual({});
    expect(sentQuery(fake, "/installations/42/dynamic-ess")).toEqual({});
  });
});

describe("getDessSettings", () => {
  const PATH = "/installations/42/dynamic-ess-settings";

  it("returns the configuration with vehicle_data flattened and VIN keys dropped", async () => {
    fake.on("GET", PATH, { json: loadFixture("dess", "settings").body });
    const settings = await getDessSettings(vrm, 42);
    expect(settings?.data.isOn).toBe(true);
    expect(settings?.vehicle_data.map((vehicle) => vehicle.idVehicle)).toEqual(["veh-1"]);
    expect(JSON.stringify(settings)).not.toContain("WVWZZZ");
  });

  it("returns null for the live 'No settings found for this site' answer", async () => {
    fake.on("GET", PATH, { json: loadFixture("dess", "settings-none").body });
    expect(await getDessSettings(vrm, 42)).toBeNull();
  });

  it("propagates other failures", async () => {
    fake.on("GET", PATH, { json: { success: false, errors: "Something else" } });
    await expect(getDessSettings(vrm, 42)).rejects.toMatchObject({ code: "api_error", why: "Something else" });
  });

  it("accepts vehicle_data as a map, an empty array or missing", () => {
    const base = { success: true, data: {} };
    expect(DessSettingsResponse.parse({ ...base, vehicle_data: [] }).vehicle_data).toEqual([]);
    expect(DessSettingsResponse.parse(base).vehicle_data).toEqual([]);
    expect(DessSettingsResponse.parse({ ...base, vehicle_data: null }).vehicle_data).toEqual([]);
    expect(DessSettingsResponse.parse({ ...base, vehicle_data: [{ idVehicle: 7 }] }).vehicle_data).toEqual([
      { idVehicle: "7" }
    ]);
  });
});

describe("isNoDessSettings", () => {
  it("matches only an api_error whose message says no settings exist", () => {
    expect(isNoDessSettings(new VrmError("api_error", { why: "No settings found for this site" }))).toBe(true);
    expect(isNoDessSettings(new VrmError("api_error", { why: "no SETTINGS found" }))).toBe(true);
    expect(isNoDessSettings(new VrmError("api_error", { why: "Other" }))).toBe(false);
    expect(isNoDessSettings(new VrmError("api_error"))).toBe(false);
    expect(isNoDessSettings(new VrmError("forbidden", { why: "No settings found" }))).toBe(false);
    expect(isNoDessSettings(new Error("No settings found"))).toBe(false);
  });
});

describe("getVehicleDessSettings", () => {
  it("sends idVehicle and returns the record", async () => {
    fake.on("GET", "/installations/42/vehicle-dess-settings", { json: loadFixture("dess", "vehicle").body });
    const vehicle = await getVehicleDessSettings(vrm, 42, "veh-1");
    expect(sentQuery(fake, "/installations/42/vehicle-dess-settings")).toEqual({ idVehicle: "veh-1" });
    expect(vehicle).toMatchObject({ idVehicle: "veh-1", customMinChargeRate: 6.9 });
  });
});

describe("getLastForecastReset", () => {
  it("sends resetType and returns last_reset", async () => {
    fake.on("GET", "/installations/42/reset-forecasts", { json: { success: true, last_reset: 1_700_000_000 } });
    expect(await getLastForecastReset(vrm, 42, "consumption")).toBe(1_700_000_000);
    expect(sentQuery(fake, "/installations/42/reset-forecasts")).toEqual({ resetType: "consumption" });
  });
});
