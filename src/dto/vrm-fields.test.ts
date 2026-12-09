import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { TimeZoneInput, paging, unitFromFormat, vrmSeconds, vrmWindow } from "./vrm-fields.js";

function caught(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("expected a throw");
}

describe("vrmSeconds", () => {
  it("passes seconds through and converts milliseconds", () => {
    expect(vrmSeconds("start", 1_700_000_000)).toBe(1_700_000_000);
    expect(vrmSeconds("start", 1_700_000_000_999)).toBe(1_700_000_000);
  });

  it("refuses values outside 2000..2100 with a bad_request naming the field", () => {
    for (const value of [0, 946_684_799, 4_102_444_800, Number.NaN]) {
      expect(caught(() => vrmSeconds("end", value))).toMatchObject({
        code: "bad_request",
        what: "Invalid end",
        why: `${value} is not a Unix time between 2000 and 2100 (seconds or milliseconds)`
      });
    }
    expect(vrmSeconds("start", 946_684_800)).toBe(946_684_800);
  });

  it("is the identity on plausible seconds and idempotent across units (property)", () => {
    fc.assert(
      fc.property(fc.integer({ min: 946_684_800, max: 4_102_444_799 }), (seconds) => {
        expect(vrmSeconds("start", seconds)).toBe(seconds);
        expect(vrmSeconds("start", seconds * 1000)).toBe(seconds);
      })
    );
  });
});

describe("vrmWindow", () => {
  it("builds the window VRM accepts", () => {
    expect(vrmWindow(undefined, undefined)).toEqual({});
    expect(vrmWindow(1_700_000_000, undefined)).toEqual({ start: 1_700_000_000 });
    expect(vrmWindow(1_700_000_000, 1_700_000_000)).toEqual({ start: 1_700_000_000, end: 1_700_000_000 });
    expect(vrmWindow(1_700_000_000_000, 1_700_000_100)).toEqual({ start: 1_700_000_000, end: 1_700_000_100 });
  });

  it("refuses end without start and end before start", () => {
    expect(caught(() => vrmWindow(undefined, 1_700_000_000))).toMatchObject({
      code: "bad_request",
      what: "Invalid end",
      why: "end needs start; VRM ignores end on its own"
    });
    expect(caught(() => vrmWindow(1_700_000_001, 1_700_000_000))).toMatchObject({
      code: "bad_request",
      what: "Invalid end",
      why: "end is before start"
    });
    expect(caught(() => vrmWindow(3, 1_700_000_000))).toMatchObject({ what: "Invalid start" });
    expect(caught(() => vrmWindow(1_700_000_000, 3))).toMatchObject({ what: "Invalid end" });
  });
});

describe("paging", () => {
  it("uses the total when VRM gives one", () => {
    expect(paging(1, 10, 10, 25)).toEqual({ page: 1, count: 10, total: 25, nextPage: 2 });
    expect(paging(3, 10, 5, 25)).toEqual({ page: 3, count: 10, total: 25, nextPage: null });
    expect(paging(2, 10, 10, 20)).toEqual({ page: 2, count: 10, total: 20, nextPage: null });
  });

  it("assumes a successor only after a full page when the total is unknown", () => {
    expect(paging(1, 10, 10, null).nextPage).toBe(2);
    expect(paging(1, 10, 9, null).nextPage).toBeNull();
  });

  it("never points past the last record (property)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 1000 }),
        fc.integer({ min: 1, max: 1000 }),
        fc.nat(1_000_000),
        (page, count, total) => {
          const { nextPage } = paging(page, count, 0, total);
          if (nextPage === null) expect(page * count).toBeGreaterThanOrEqual(total);
          else expect((nextPage - 1) * count).toBeLessThan(total);
        }
      )
    );
  });
});

describe("unitFromFormat", () => {
  it("strips printf conversions and keeps the unit", () => {
    expect(unitFromFormat("%.1F V")).toBe("V");
    expect(unitFromFormat("%.0F %%")).toBe("%");
    expect(unitFromFormat("%d W")).toBe("W");
    expect(unitFromFormat("%-08.3f kWh")).toBe("kWh");
    expect(unitFromFormat("%.12f A")).toBe("A");
    expect(unitFromFormat("%s")).toBeNull();
    expect(unitFromFormat("  ")).toBeNull();
    expect(unitFromFormat(null)).toBeNull();
    expect(unitFromFormat(undefined)).toBeNull();
  });
});

describe("TimeZoneInput", () => {
  it("accepts IANA zones and nothing else", () => {
    expect(TimeZoneInput.parse("Pacific/Chatham")).toBe("Pacific/Chatham");
    expect(TimeZoneInput.parse(undefined)).toBeUndefined();
    expect(TimeZoneInput.safeParse("Mars/Olympus").success).toBe(false);
    expect(TimeZoneInput.safeParse(`Europe/${"x".repeat(60)}`).success).toBe(false);
  });

  it("hands the canonical spelling downstream (WS3 F6)", () => {
    expect(TimeZoneInput.parse("europe/paris")).toBe("Europe/Paris");
    expect(TimeZoneInput.parse("PACIFIC/CHATHAM")).toBe("Pacific/Chatham");
  });
});
