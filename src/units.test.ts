import { fc, test as propTest } from "@fast-check/vitest";
import { describe, expect, it } from "vitest";
import { finiteOrNull, kwToW, parseDecimal, parseVrmUnit, percentOrNull, round, whToKwh } from "./units.js";

describe("parseVrmUnit", () => {
  it.each([
    ["W", "W"],
    [" kWh ", "kWh"],
    ["KW", "kW"],
    ["%", "percent"],
    ["\u00B0C", "celsius"],
    ["degC", "celsius"],
    ["V", "V"],
    ["A", "A"],
    ["Hz", "Hz"],
    ["VA", "VA"],
    ["Wh", "Wh"],
    ["s", "seconds"],
    ["ms", "ms"],
    ["C", "celsius"]
  ])("maps %s to %s", (label, unit) => {
    expect(parseVrmUnit(label)).toBe(unit);
  });

  it("returns undefined for unknown units", () => {
    expect(parseVrmUnit("furlongs")).toBeUndefined();
    expect(parseVrmUnit("")).toBeUndefined();
  });
});

describe("parseDecimal", () => {
  it.each([
    ["12.5", 12.5],
    ["12,5", 12.5],
    ["-3", -3],
    ["+4", 4],
    [".5", 0.5],
    [",5", 0.5],
    [" 7 ", 7],
    ["1e3", 1000],
    ["2.5E-1", 0.25]
  ])("parses %s", (text, value) => {
    expect(parseDecimal(text)).toBe(value);
  });

  it.each([
    ["12.25", 12.25],
    [",25", 0.25],
    ["1e10", 1e10]
  ])("parses multi-digit parts in %s", (text, value) => {
    expect(parseDecimal(text)).toBe(value);
  });

  it.each(["", "abc", "1,234.5", "1.234,5", "12.", "--1", "NaN", "Infinity", "0x10", "1e999"])("rejects %s", (text) => {
    expect(parseDecimal(text)).toBeNull();
  });

  propTest.prop([fc.double({ min: -1e6, max: 1e6, noNaN: true })])("accepts dot and comma decimals alike", (value) => {
    const text = value.toFixed(3);
    expect(parseDecimal(text)).toBe(Number(text));
    expect(parseDecimal(text.replace(".", ","))).toBe(Number(text));
  });
});

describe("finiteOrNull", () => {
  it.each([
    [5, 5],
    [Number.NaN, null],
    [Number.POSITIVE_INFINITY, null],
    ["4,5", 4.5],
    ["", null],
    ["  ", null],
    [null, null],
    [undefined, null],
    [true, null],
    [{}, null]
  ])("maps %j to %j", (input, output) => {
    expect(finiteOrNull(input)).toBe(output);
  });
});

describe("round and conversions", () => {
  it("rounds and avoids -0", () => {
    expect(round(1.23456)).toBe(1.23);
    expect(round(1.235, 1)).toBe(1.2);
    expect(round(-0.001)).toBe(0);
    expect(Object.is(round(-0.001), 0)).toBe(true);
    expect(round(null)).toBeNull();
    expect(round(12.5, 0)).toBe(13);
  });

  it("converts energy and power", () => {
    expect(whToKwh(1500)).toBe(1.5);
    expect(whToKwh(null)).toBeNull();
    expect(kwToW(1.5)).toBe(1500);
    expect(kwToW(null)).toBeNull();
  });

  it("clamps percentages", () => {
    expect(percentOrNull(55.5)).toBe(55.5);
    expect(percentOrNull(-3)).toBe(0);
    expect(percentOrNull(130)).toBe(100);
    expect(percentOrNull("80")).toBe(80);
    expect(percentOrNull("x")).toBeNull();
  });
});
