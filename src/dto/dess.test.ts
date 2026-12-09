import { describe, expect, it } from "vitest";
import { loadFixture } from "../../test/support/fixtures.js";
import { DessSettingsResponse, DynamicEssResponse, VehicleDessResponse } from "../vrm/endpoints/dess.js";
import {
  clockTimeOrNull,
  siteTimeZone,
  toDessSessionDto,
  toDessSettingsDto,
  toDessVehicleDto,
  toDynamicEssDto,
  toForecastResetDto,
  toPriceSlots,
  toVehicleDessDto
} from "./dess.js";

describe("clockTimeOrNull", () => {
  it("normalises 24-hour HH:MM times and rejects anything else", () => {
    expect(clockTimeOrNull("7:00")).toBe("07:00");
    expect(clockTimeOrNull(" 23:59 ")).toBe("23:59");
    expect(clockTimeOrNull("24:00")).toBe("24:00");
    for (const value of ["24:01", "25:00", "7", "07:60", "", null, undefined, "7:00pm"]) {
      expect(clockTimeOrNull(value)).toBeNull();
    }
  });
});

describe("siteTimeZone", () => {
  it("uses VRM's zone when valid", () => {
    expect(siteTimeZone("Europe/Amsterdam", "UTC")).toBe("Europe/Amsterdam");
    expect(siteTimeZone("Nowhere/Land", "UTC")).toBe("UTC");
    expect(siteTimeZone(null, "Asia/Tokyo")).toBe("Asia/Tokyo");
    expect(siteTimeZone(undefined, "UTC")).toBe("UTC");
  });
});

describe("toDessVehicleDto", () => {
  it("falls back from defaults to stored fields to dessSettings", () => {
    const fromTop = toDessVehicleDto(
      { idVehicle: "a", targetSOC: 70, handOffTime: "6:30", optimalChargingEnabled: 0, customMinChargeRate: 6.9 },
      "UTC"
    );
    expect(fromTop).toMatchObject({
      defaultTargetSocPercent: 70,
      targetSocPercent: 70,
      handOffTime: "06:30",
      optimalCharging: false,
      minChargeRateKw: 6.9,
      targetSocEditable: null
    });
    const fromStored = toDessVehicleDto(
      {
        idVehicle: "b",
        batteryCapacity: 60,
        maxChargeRate: 7,
        dessSettings: {
          targetSOC: 65,
          handOffTime: "08:00",
          optimalChargingEnabled: true,
          customBatteryCapacity: 58,
          customMaxChargeRate: 6
        }
      },
      "UTC"
    );
    expect(fromStored).toMatchObject({
      defaultTargetSocPercent: 65,
      handOffTime: "08:00",
      optimalCharging: true,
      batteryCapacityKwh: 58,
      maxChargeRateKw: 6
    });
    const bare = toDessVehicleDto(
      {
        idVehicle: "c",
        batteryCapacity: 60,
        maxChargeRate: 7,
        customName: " ",
        name: " Brand Model ",
        isPluggedIn: null
      },
      "UTC"
    );
    expect(bare).toEqual({
      idVehicle: "c",
      name: "Brand Model",
      instance: null,
      pluggedIn: null,
      socPercent: null,
      targetSocPercent: null,
      defaultTargetSocPercent: null,
      targetSocEditable: null,
      handOffTime: null,
      handOffAt: null,
      customSchedule: null,
      optimalCharging: null,
      batteryCapacityKwh: 60,
      maxChargeRateKw: 7,
      minChargeRateKw: null
    });
    expect(toDessVehicleDto({ idVehicle: "e", isPluggedIn: false }, "UTC").pluggedIn).toBe(false);
  });

  it("clamps SoC to 0..100 and gives the effective values precedence", () => {
    const dto = toDessVehicleDto(
      {
        idVehicle: "d",
        currentSoc: 104,
        defaults: { targetSOC: 80, handOffTime: "07:00" },
        targetSOC: 50,
        effective: { targetSoc: 95, isTargetSocEditable: 1, hasCustomSchedule: false, handOffTimestamp: 1_796_713_200 },
        chargeNowTriggeredAt: 0
      },
      "Europe/Amsterdam"
    );
    expect(dto).toMatchObject({
      socPercent: 100,
      targetSocPercent: 95,
      defaultTargetSocPercent: 80,
      targetSocEditable: true,
      customSchedule: false,
      handOffAt: "2026-12-08T08:00:00+01:00"
    });
    expect(toDessVehicleDto({ idVehicle: "f", currentSoc: -3 }, "UTC").socPercent).toBe(0);
  });
});

describe("toDynamicEssDto", () => {
  it("maps the spec-shaped fixture in the site's zone", () => {
    const raw = DynamicEssResponse.parse(loadFixture("dess", "dynamic-ess").body).data;
    const dto = toDynamicEssDto(raw, 1, "UTC");
    expect(dto.timeZone).toBe("Europe/Amsterdam");
    expect(dto.sessions[0]?.handOffAt).toBe("2026-12-08T08:00:00+01:00");
  });

  it("handles an empty data object", () => {
    expect(toDynamicEssDto({}, 1, "Asia/Tokyo")).toEqual({
      idSite: 1,
      timeZone: "Asia/Tokyo",
      currency: null,
      minSocPercent: null,
      lastHourConsumptionKwh: null,
      lastHourSolarKwh: null,
      vehicles: [],
      sessions: []
    });
  });

  it("stringifies numeric instance ids and blanks empty ones", () => {
    const empty = {
      socPercent: null,
      targetSocPercent: null,
      handOffAt: null,
      batteryCapacityKwh: null,
      maxChargeRateKw: null
    };
    expect(toDessSessionDto({ evcsInstance: 41, evInstance: "" }, "UTC")).toEqual({
      evcsInstance: "41",
      evInstance: null,
      ...empty
    });
    expect(toDessSessionDto({ evcsInstance: null }, "UTC")).toEqual({ evcsInstance: null, evInstance: null, ...empty });
  });
});

describe("toPriceSlots", () => {
  it("names weekdays, drops unknown day numbers and keeps unparseable times verbatim", () => {
    expect(
      toPriceSlots("sell", [
        {
          days: [6, 7, 0],
          schedule: [
            { from: "7:00", to: "late", price: "abc" },
            { from: "dawn", to: "24:00", price: 1 }
          ]
        },
        { days: [], schedule: [] }
      ])
    ).toEqual([
      { side: "sell", days: ["Sun", "Mon"], from: "07:00", to: "late", price: null },
      { side: "sell", days: ["Sun", "Mon"], from: "dawn", to: "24:00", price: 1 }
    ]);
    expect(toPriceSlots("buy", null)).toEqual([]);
    expect(toPriceSlots("buy", undefined)).toEqual([]);
  });
});

describe("toDessSettingsDto", () => {
  it("maps the spec example and the never-configured state", () => {
    const raw = DessSettingsResponse.parse(loadFixture("dess", "settings").body);
    expect(toDessSettingsDto(raw, 1)).toMatchObject({
      configured: true,
      gridRestriction: "unrestricted",
      vehicleIds: ["veh-1"]
    });
    const none = toDessSettingsDto(null, 1);
    expect(none).toMatchObject({
      configured: false,
      enabled: null,
      canSellToGrid: null,
      fixedPrices: [],
      vehicleIds: []
    });
    expect(Object.values(none).filter((value) => value !== null && !Array.isArray(value))).toEqual([1, false]);
  });
});

describe("toVehicleDessDto and toForecastResetDto", () => {
  it("wraps one vehicle", () => {
    const raw = VehicleDessResponse.parse(loadFixture("dess", "vehicle").body).records;
    expect(toVehicleDessDto(raw, 3, "UTC")).toEqual({
      idSite: 3,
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

  it("treats 0 and implausible values as never reset and reads milliseconds", () => {
    const options = { idSite: 1, resetType: "solar" as const, timeZone: "UTC" };
    expect(toForecastResetDto(0, options)).toMatchObject({ timeZone: "UTC", lastReset: null });
    expect(toForecastResetDto(-1, options)).toMatchObject({ timeZone: "UTC", lastReset: null });
    expect(toForecastResetDto(42, options)).toMatchObject({ timeZone: "UTC", lastReset: null });
    expect(toForecastResetDto(1_796_644_800_000, options).lastReset).toBe("2026-12-07T12:00:00+00:00");
  });
});
