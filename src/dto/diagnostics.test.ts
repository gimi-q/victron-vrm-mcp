import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_STALE_AFTER_S,
  decodeFirmwareVersion,
  matchesFilter,
  toDataAttributesDto,
  toDiagnosticDto,
  toDiagnosticsDto,
  toFirmwaresDto
} from "./diagnostics.js";
import type { DiagnosticDto } from "./diagnostics.js";
import type { DataAttributeEntry, DiagnosticRecord, Firmware } from "../vrm/endpoints/diagnostics.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);
const NOW_S = NOW / 1000;
const OPTIONS = { staleAfterS: DEFAULT_STALE_AFTER_S, timeZone: "UTC", nowMs: NOW };

describe("toDiagnosticDto", () => {
  it("flags a value stale strictly after staleAfterS", () => {
    const at = (age: number) => toDiagnosticDto({ timestamp: NOW_S - age }, OPTIONS);
    expect(at(1800)).toMatchObject({ ageS: 1800, stale: false });
    expect(at(1801)).toMatchObject({ ageS: 1801, stale: true });
    expect(DEFAULT_STALE_AFTER_S).toBe(1800);
  });

  it("treats an unknown time as stale and reads millisecond timestamps", () => {
    expect(toDiagnosticDto({ timestamp: null }, OPTIONS)).toMatchObject({ loggedAt: null, ageS: null, stale: true });
    expect(toDiagnosticDto({}, OPTIONS)).toMatchObject({ loggedAt: null, ageS: null, stale: true });
    expect(toDiagnosticDto({ timestamp: NOW - 60_000 }, OPTIONS).ageS).toBe(60);
  });

  it("keeps numeric raw values as numbers and the rest as trimmed text", () => {
    const map = (fields: Partial<DiagnosticRecord>) => toDiagnosticDto({ timestamp: NOW_S, ...fields }, OPTIONS);
    expect(map({ rawValue: "12.5" }).rawValue).toBe(12.5);
    expect(map({ rawValue: 3 }).rawValue).toBe(3);
    expect(map({ rawValue: " On " }).rawValue).toBe("On");
    expect(map({ rawValue: "" }).rawValue).toBeNull();
    expect(map({ rawValue: null }).rawValue).toBeNull();
    expect(map({ formattedValue: 7, code: " ", Device: "Gateway " })).toMatchObject({
      value: "7",
      code: null,
      device: "Gateway"
    });
  });
});

describe("matchesFilter", () => {
  const dto = { code: "bv", device: "Battery Monitor", instance: 2 } as DiagnosticDto;
  const blank = { code: null, device: null, instance: null } as DiagnosticDto;

  it("passes everything without filters and an empty code list", () => {
    expect(matchesFilter(dto, {})).toBe(true);
    expect(matchesFilter(dto, { codes: [] })).toBe(true);
  });

  it("applies each filter on its own", () => {
    expect(matchesFilter(dto, { codes: ["bv"] })).toBe(true);
    expect(matchesFilter(dto, { codes: ["BV"] })).toBe(false);
    expect(matchesFilter(dto, { instance: 2 })).toBe(true);
    expect(matchesFilter(dto, { instance: 0 })).toBe(false);
    expect(matchesFilter(dto, { device: "MONITOR" })).toBe(true);
    expect(matchesFilter(dto, { device: "gateway" })).toBe(false);
    expect(matchesFilter(blank, { codes: [""] })).toBe(true);
    expect(matchesFilter(blank, { codes: ["bv"] })).toBe(false);
    expect(matchesFilter(blank, { device: "x" })).toBe(false);
  });
});

describe("toDiagnosticsDto", () => {
  it("counts stale records after filtering and pages on VRM's records", () => {
    const records: DiagnosticRecord[] = [
      { code: "a", timestamp: NOW_S },
      { code: "b", timestamp: NOW_S - 10_000 },
      { code: "c", timestamp: null }
    ];
    const dto = toDiagnosticsDto(
      { records, total: null },
      { ...OPTIONS, idSite: 1, page: 1, count: 3, filter: { codes: ["b", "c"] }, locationPrecision: "none" }
    );
    expect(dto.records.map((record) => record.code)).toEqual(["b", "c"]);
    expect(dto.staleCount).toBe(2);
    expect(dto.staleAfterS).toBe(1800);
    expect(dto.paging.nextPage).toBe(2);
    expect(dto.locationWithheld).toBe(0);
  });
});

describe("toDiagnosticsDto location policy (ADR-005, regression: WS1 F1)", () => {
  // The GPS records as VRM sends them (code lt/lg), plus the same reading under codes this server
  // has never seen, recognised by format or by description only.
  const records: DiagnosticRecord[] = [
    {
      code: "lt",
      description: "Latitude",
      formatWithUnit: "%.5F LAT",
      rawValue: 47.123456,
      formattedValue: "47.12346 LAT",
      timestamp: NOW_S
    },
    {
      code: "lg",
      description: "Longitude",
      formatWithUnit: "%.5F LNG",
      rawValue: 8.654321,
      formattedValue: "8.65432 LNG",
      timestamp: NOW_S
    },
    { code: "x1", formatWithUnit: "%.5F LAT", rawValue: "47.123456", timestamp: NOW_S },
    { code: "x2", description: "GPS Longitude", rawValue: 8.654321, timestamp: NOW_S - 10_000 },
    { code: "x3", description: "Altitude", rawValue: 312.4, timestamp: NOW_S },
    { code: "x4", description: "Latitude", rawValue: "unknown", timestamp: NOW_S },
    { code: "bv", description: "Battery voltage", formatWithUnit: "%.2F V", rawValue: 12.5, timestamp: NOW_S }
  ];
  const map = (locationPrecision: "none" | "city" | "exact", codes?: string[]) =>
    toDiagnosticsDto(
      { records, total: null },
      { ...OPTIONS, idSite: 1, page: 1, count: 100, filter: { codes }, locationPrecision }
    );

  it("withholds every GPS value at none, by code, format and description, and counts them", () => {
    const dto = map("none");
    expect(dto.records.map((record) => record.code)).toEqual(["bv"]);
    expect(dto.locationWithheld).toBe(6);
    expect(JSON.stringify(dto)).not.toMatch(/47\.|8\.65|312/);
  });

  it("rounds latitude and longitude to 2 decimals at city, drops altitude and unparseable values", () => {
    const dto = map("city");
    expect(dto.records.map((record) => [record.code, record.rawValue, record.value])).toEqual([
      ["lt", 47.12, "47.12"],
      ["lg", 8.65, "8.65"],
      ["x1", 47.12, "47.12"],
      ["x2", 8.65, "8.65"],
      ["bv", 12.5, null]
    ]);
    expect(dto.locationWithheld).toBe(2);
    expect(dto.staleCount).toBe(1);
  });

  it("keeps exact values at exact", () => {
    const dto = map("exact");
    expect(dto.records).toHaveLength(7);
    expect(dto.records[0]).toMatchObject({ rawValue: 47.123456, value: "47.12346 LAT" });
    expect(dto.locationWithheld).toBe(0);
  });

  it("withholds a value without code or description below exact (fail closed)", () => {
    const bare: DiagnosticRecord[] = [
      { rawValue: 47.123456, timestamp: NOW_S },
      { description: "Tank level", rawValue: 40, timestamp: NOW_S }
    ];
    const run = (locationPrecision: "none" | "city" | "exact") =>
      toDiagnosticsDto(
        { records: bare, total: null },
        { ...OPTIONS, idSite: 1, page: 1, count: 100, filter: {}, locationPrecision }
      );
    for (const precision of ["none", "city"] as const) {
      expect(run(precision).records.map((record) => record.rawValue)).toEqual([40]);
      expect(run(precision).locationWithheld).toBe(1);
    }
    expect(run("exact").records).toHaveLength(2);
  });

  it("counts only records the filter kept", () => {
    expect(map("none", ["bv", "lt"]).locationWithheld).toBe(1);
  });
});

describe("toDataAttributesDto", () => {
  const raw: DataAttributeEntry[] = [
    { idDataAttribute: 30, code: "bv", description: "Battery voltage", formatWithUnit: "%.2F V", dataType: "float" },
    { idDataAttribute: 2, code: "IV1", description: "Input voltage", formatWithUnit: "%.0F V" },
    { idDataAttribute: 5, code: "bs", description: "State of charge", formatWithUnit: "%.1F %%" },
    { idDataAttribute: 9 }
  ];

  it("sorts by id, searches code and description and slices", () => {
    expect(toDataAttributesDto(raw, { limit: 10, offset: 0 }).attributes.map((a) => a.idDataAttribute)).toEqual([
      2, 5, 9, 30
    ]);
    const voltage = toDataAttributesDto(raw, { search: " voltage ", limit: 1, offset: 0 });
    expect(voltage).toMatchObject({ total: 4, matched: 2, nextOffset: 1 });
    expect(voltage.attributes).toEqual([
      { idDataAttribute: 2, code: "IV1", description: "Input voltage", unit: "V", dataType: null }
    ]);
    expect(toDataAttributesDto(raw, { search: "BS", limit: 5, offset: 0 }).attributes.map((a) => a.unit)).toEqual([
      "%"
    ]);
    expect(toDataAttributesDto(raw, { search: "voltage", limit: 1, offset: 1 })).toMatchObject({ nextOffset: null });
    const tail = toDataAttributesDto(raw, { search: "", limit: 2, offset: 2 }).attributes;
    expect(tail.map((a) => a.idDataAttribute)).toEqual([9, 30]);
    expect(toDataAttributesDto(raw, { search: "Stryker", limit: 5, offset: 0 }).matched).toBe(0);
  });
});

describe("decodeFirmwareVersion", () => {
  it("decodes Victron's hex encoding", () => {
    expect(decodeFirmwareVersion(0x321ff)).toBe("3.21");
    expect(decodeFirmwareVersion(205311)).toBe("3.21");
    expect(decodeFirmwareVersion(0x161ff)).toBe("1.61");
    expect(decodeFirmwareVersion(0x1004ff)).toBe("10.04");
    expect(decodeFirmwareVersion(0x10405)).toBe("1.04 build 05");
    expect(decodeFirmwareVersion(0x5ff)).toBe("0.05");
    expect(decodeFirmwareVersion(0x12ff)).toBe("0.12");
  });

  it("returns null for values it cannot decode", () => {
    for (const value of [null, undefined, 0, 0xff, -1, 1.5, Number.MAX_SAFE_INTEGER + 2]) {
      expect(decodeFirmwareVersion(value)).toBeNull();
    }
  });

  it("always yields major.minor with two minor digits (property)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 0x100, max: 0xffffff }), (value) => {
        expect(decodeFirmwareVersion(value)).toMatch(/^[0-9a-f]+\.[0-9a-f]{2}( build [0-9a-f]{2})?$/);
      })
    );
  });
});

describe("toFirmwaresDto", () => {
  const raw: Firmware[] = [
    { idProduct: "0xA320", firmwareVersion: 0x321ff, minVersion: "3.00", fileName: "a.bup", md5sum: "m", idRelease: 1 },
    { idProduct: "0xA321" }
  ];

  it("filters by product id case-insensitively and slices", () => {
    expect(toFirmwaresDto(raw, { productId: " 0xa321 ", limit: 10, offset: 0 })).toEqual({
      total: 2,
      matched: 1,
      firmwares: [
        {
          idProduct: "0xA321",
          version: null,
          firmwareVersion: null,
          minVersion: null,
          fileName: null,
          md5sum: null,
          idRelease: null
        }
      ],
      nextOffset: null
    });
    expect(toFirmwaresDto(raw, { productId: "", limit: 1, offset: 0 })).toMatchObject({ matched: 2, nextOffset: 1 });
    expect(toFirmwaresDto(raw, { limit: 1, offset: 0 }).firmwares.map((f) => f.version)).toEqual(["3.21"]);
    expect(toFirmwaresDto(raw, { limit: 5, offset: 1 }).firmwares.map((f) => f.idProduct)).toEqual(["0xA321"]);
  });
});
