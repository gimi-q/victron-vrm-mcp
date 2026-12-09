import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { formatLocalIso } from "../time.js";
import { loadFixture } from "../../test/support/fixtures.js";
import { VrmError } from "../vrm/errors.js";
import { WidgetResponse } from "../vrm/endpoints/widgets.js";
import { downsample } from "./series.js";
import {
  applyLocationPolicy,
  checkWidgetArgs,
  isoFromSeconds,
  orderedIds,
  toWidgetDto,
  unitFromFormat,
  WidgetDto
} from "./widgets.js";
import type { LocationPrecision } from "./location.js";
import type { WidgetDtoOptions, WidgetRecord, WidgetSeries } from "./widgets.js";

const AS_OF = Date.UTC(2026, 11, 7, 12, 0, 0);
const fixture = (name: string) => WidgetResponse.parse(loadFixture("widgets", name).body);
const options = (over: Partial<WidgetDtoOptions> = {}): WidgetDtoOptions => ({
  idSite: 151734,
  widget: "BatterySummary",
  instance: 288,
  asOfMs: AS_OF,
  maxPoints: 300,
  maxIntervals: 50,
  includeRaw: false,
  // Mapping tests run at exact; the location privacy tests set the precision explicitly.
  locationPrecision: "exact",
  maxOutputBytes: 100_000,
  ...over
});
const raw = (data: unknown, extra: Record<string, unknown> = {}) =>
  WidgetResponse.parse({ success: true, records: { data, ...extra } });

describe("toWidgetDto: current values", () => {
  it("maps the live BatterySummary in VRM's display order, with units and reading times", () => {
    const dto = toWidgetDto(fixture("battery-summary"), options());
    expect(WidgetDto.parse(dto)).toEqual(dto);
    expect(dto.records.map((record) => record.code)).toEqual([
      "AL",
      "AH",
      "ALS",
      "AHS",
      "ASoc",
      "ALT",
      "AHT",
      "AM",
      "V",
      "I",
      "CE",
      "SOC",
      "TTG",
      "Relay"
    ]);
    const at = formatLocalIso(AS_OF - 26_000, "UTC");
    expect(dto.records.find((record) => record.code === "V")).toEqual({
      idDataAttribute: 47,
      code: "V",
      description: "Voltage",
      formattedValue: "13.39 V",
      rawValue: 13.39,
      unit: "V",
      ts: at,
      endTs: null
    });
    expect(dto.records.find((record) => record.code === "SOC")).toMatchObject({ rawValue: 99.8, unit: "%" });
    expect(dto.records.find((record) => record.code === "Relay")).toMatchObject({ rawValue: "Open", unit: null });
    expect(dto).toMatchObject({ series: [], downsampled: false, note: null, raw: null, instance: 288 });
  });

  it("takes the unit from the value itself when it differs from the attribute metadata (tank in L, not M3)", () => {
    const dto = toWidgetDto(fixture("tank-summary"), options({ widget: "TankSummary", instance: 20 }));
    expect(dto.records.find((record) => record.code === "tc")).toMatchObject({
      rawValue: 130,
      unit: "L",
      formattedValue: "130 L",
      ts: formatLocalIso(AS_OF - 398_190_000, "UTC")
    });
  });

  it("falls back to the metadata for the description and unit, and to value when rawValue is absent", () => {
    const dto = toWidgetDto(
      raw(
        { "8": { code: "IV1", value: "230.5" } },
        { meta: { "8": { code: "IV1", description: "Input voltage", formatWithUnit: "%.1F V" } } }
      ),
      options({ widget: "Status" })
    );
    expect(dto.records).toEqual([
      {
        idDataAttribute: 8,
        code: "IV1",
        description: "Input voltage",
        formattedValue: null,
        rawValue: 230.5,
        unit: "V",
        ts: null,
        endTs: null
      }
    ]);
  });

  it("gives no reading time when VRM sends secondsAgo as null", () => {
    const dto = toWidgetDto(raw({ "9": { code: "X", secondsAgo: null, rawValue: "2" } }), options());
    expect(dto.records[0]).toMatchObject({ ts: null, rawValue: 2 });
  });

  it("returns null rather than guessing when a value has no name, unit, value or plausible time", () => {
    const dto = toWidgetDto(raw({ "9": { code: "X", secondsAgo: 2e9, rawValue: null } }), options());
    expect(dto.records).toEqual([
      {
        idDataAttribute: 9,
        code: "X",
        description: null,
        formattedValue: null,
        rawValue: null,
        unit: null,
        ts: null,
        endTs: null
      }
    ]);
  });
});

describe("toWidgetDto: state history", () => {
  it("maps the live VeBusState intervals to labelled records in time order", () => {
    const dto = toWidgetDto(fixture("vebus-state"), options({ widget: "VeBusState", instance: 257 }));
    expect(dto.records).toHaveLength(6);
    expect(dto.records[0]).toEqual({
      idDataAttribute: 40,
      code: "S",
      description: "VE.Bus state",
      formattedValue: "Inverting",
      rawValue: 9,
      unit: null,
      ts: formatLocalIso(1796578280 * 1000, "UTC"),
      endTs: formatLocalIso(1796578339 * 1000, "UTC")
    });
    expect(dto.records.map((record) => record.formattedValue)).toEqual([
      "Inverting",
      "Absorption",
      "Inverting",
      "Absorption",
      "Inverting",
      "Absorption"
    ]);
  });

  it("sorts by start time, keeps unlabelled and null states, and uses the id when metadata is missing", () => {
    const dto = toWidgetDto(
      raw(
        {
          "7": {
            "0": { "0": "3", "1": 1796578400, "2": null },
            "1": { "0": null, "1": 1796578300, "2": 1796578400 },
            "2": { "0": 5, "1": 1796578200, "2": 1796578300 }
          }
        },
        { enums: { "7": { "5": "Float" } } }
      ),
      options({ widget: "VeBusState" })
    );
    expect(
      dto.records.map((record) => [record.code, record.formattedValue, record.rawValue, record.endTs !== null])
    ).toEqual([
      ["7", "Float", 5, true],
      ["7", null, null, true],
      ["7", "3", 3, false]
    ]);
    expect(dto.records[0]?.description).toBeNull();
  });

  it("keeps only the latest maxIntervals intervals per attribute and says so", () => {
    const intervals = Object.fromEntries(
      Array.from({ length: 5 }, (_, index) => [
        String(index),
        { "0": String(index), "1": 1796578000 + index * 60, "2": 1796578060 + index * 60 }
      ])
    );
    const dto = toWidgetDto(
      raw({ "7": intervals, "8": { "0": { "0": "1", "1": 1796578000, "2": null } } }),
      options({ maxIntervals: 2 })
    );
    expect(dto.records.map((record) => [record.code, record.rawValue])).toEqual([
      ["7", 3],
      ["7", 4],
      ["8", 1]
    ]);
    expect(dto.downsampled).toBe(true);
    expect(dto.note).toBe(
      "Kept the latest 2 of up to 5 state intervals per attribute; narrow start/end or raise maxPoints for more."
    );
    const exact = toWidgetDto(raw({ "7": intervals }), options({ maxIntervals: 5 }));
    expect([exact.records.length, exact.downsampled, exact.note]).toEqual([5, false, null]);
  });

  it("works without any enums block", () => {
    const dto = toWidgetDto(raw({ "7": { "0": { "0": "on", "1": 1796578200, "2": 1796578300 } } }), options());
    expect(dto.records[0]).toMatchObject({ formattedValue: "on", rawValue: "on" });
  });
});

describe("toWidgetDto: Graph", () => {
  it("maps the live Graph series with units and ISO times", () => {
    const dto = toWidgetDto(fixture("graph-voltage-soc"), options({ widget: "Graph" }));
    expect(dto.records).toEqual([]);
    expect(dto.series.map((series) => [series.code, series.unit, series.pointsTotal, series.points.length])).toEqual([
      ["V", "V", 10, 10],
      ["SOC", "%", 10, 10]
    ]);
    expect(dto.series[0]?.points[0]).toEqual({ ts: "2026-12-07T16:31:22+00:00", value: 13.65 });
    expect(dto.downsampled).toBe(false);
    expect(dto.note).toBeNull();
  });

  it("downsamples to maxPoints, keeps gaps as null, drops implausible times and flags it", () => {
    const points = Array.from({ length: 50 }, (_, index) => [1796661000 + index * 60, index % 7 === 0 ? null : index]);
    const dto = toWidgetDto(raw({ "51": [...points, [12, 1]] }), options({ widget: "Graph", maxPoints: 5 }));
    const [series] = dto.series;
    expect(series).toMatchObject({ code: "51", description: null, unit: null, pointsTotal: 50 });
    expect(series?.points.map((point) => point.value)).toEqual([null, 12, 25, 37, null]);
    expect(dto.downsampled).toBe(true);
  });
});

describe("toWidgetDto: empty, unknown and raw", () => {
  it("explains an empty answer without an instance", () => {
    const dto = toWidgetDto(
      fixture("ev-charger-summary-no-instance"),
      options({ widget: "EvChargerSummary", instance: null })
    );
    expect(dto.records).toEqual([]);
    expect(dto.note).toMatch(/need the device instance/);
  });

  it("explains an empty answer for a given instance", () => {
    expect(toWidgetDto(raw({}), options()).note).toBe(
      "VRM returned no values for this device instance and time range."
    );
  });

  it("skips and counts attributes with an unknown shape", () => {
    const dto = toWidgetDto(raw({ "1": { code: "V", rawValue: 1 }, "2": 42, "3": "x" }), options());
    expect(dto.records.map((record) => [record.idDataAttribute, record.code, record.rawValue])).toEqual([[1, "V", 1]]);
    expect(dto.note).toBe("2 attribute(s) had a shape this server does not read; use includeRaw=true.");
  });

  it("joins several notes with a space", () => {
    expect(toWidgetDto(raw({ "2": 42 }), options()).note).toBe(
      "VRM returned no values for this device instance and time range. 1 attribute(s) had a shape this server does not read; use includeRaw=true."
    );
  });

  it("includes the raw records only on request and only within half the output budget", () => {
    const small = raw({ "1": { code: "V", rawValue: 1 } });
    expect(toWidgetDto(small, options()).raw).toBeNull();
    expect(toWidgetDto(small, options({ includeRaw: true, locationPrecision: "exact" })).raw).toEqual(small.records);
    const bytes = new TextEncoder().encode(JSON.stringify(small.records)).length;
    expect(
      toWidgetDto(small, options({ includeRaw: true, locationPrecision: "exact", maxOutputBytes: bytes * 2 })).raw
    ).toEqual(small.records);
    const over = toWidgetDto(
      small,
      options({ includeRaw: true, locationPrecision: "exact", maxOutputBytes: bytes * 2 - 2 })
    );
    expect(over.raw).toBeNull();
    expect(over.note).toBe(`raw omitted: ${bytes} bytes is over half the ${bytes * 2 - 2} byte output budget.`);
  });

  it("counts raw size in UTF-8 bytes, not characters", () => {
    const small = raw({ "1": { code: "T", formattedValue: "18 \u00b0C" } });
    const bytes = new TextEncoder().encode(JSON.stringify(small.records)).length;
    expect(bytes).toBe(JSON.stringify(small.records).length + 1);
    expect(
      toWidgetDto(small, options({ includeRaw: true, locationPrecision: "exact", maxOutputBytes: bytes * 2 - 1 })).raw
    ).toBeNull();
  });
});

describe("unitFromFormat", () => {
  it.each([
    ["%.2F V", "V"],
    ["%.12F V", "V"],
    ["%.1F %%", "%"],
    ["%.0F \u00b0C", "\u00b0C"],
    ["%.3F M3", "M3"],
    ["%.5F LAT", "LAT"],
    ["%s", null],
    ["%d kWh", "kWh"],
    ["%-08.2f W", "W"],
    ["", null],
    [null, null],
    [undefined, null]
  ])("%j -> %j", (format, unit) => {
    expect(unitFromFormat(format)).toBe(unit);
  });
});

describe("isoFromSeconds", () => {
  it("converts plausible Unix seconds and rejects the rest", () => {
    expect(isoFromSeconds(1796661082)).toBe("2026-12-07T16:31:22+00:00");
    expect(isoFromSeconds(946684800)).toBe("2000-01-01T00:00:00+00:00");
    expect(isoFromSeconds(946684799)).toBeNull();
    expect(isoFromSeconds(null)).toBeNull();
    expect(isoFromSeconds(undefined)).toBeNull();
  });
});

describe("downsample", () => {
  it("keeps short inputs whole (as a copy)", () => {
    const items = [1, 2, 3];
    const out = downsample(items, 3);
    expect(out).toEqual(items);
    expect(out).not.toBe(items);
  });

  it("picks evenly spaced items including both ends", () => {
    expect(downsample([0, 1, 2, 3, 4, 5, 6, 7, 8, 9], 4)).toEqual([0, 3, 6, 9]);
  });

  it("property: returns min(n, max) items, in order, from the input, with first and last kept", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer(), { minLength: 1, maxLength: 400 }),
        fc.integer({ min: 2, max: 50 }),
        (values, max) => {
          const items = values.map((value, index) => ({ index, value }));
          const out = downsample(items, max);
          expect(out).toHaveLength(Math.min(items.length, max));
          expect(out[0]).toBe(items[0]);
          expect(out.at(-1)).toBe(items.at(-1));
          for (let i = 1; i < out.length; i += 1)
            expect((out[i] as { index: number }).index).toBeGreaterThan((out[i - 1] as { index: number }).index);
        }
      )
    );
  });
});

describe("orderedIds", () => {
  it("puts attributeOrder first, then the remaining numeric ids ascending, ignoring other keys", () => {
    expect(orderedIds({ "5": 1, "40": 1, "3": 1, hasOldData: false, secondsAgo: {} }, [40, 99])).toEqual([40, 3, 5]);
    expect(orderedIds({ "10": 1, "2": 1 }, undefined)).toEqual([2, 10]);
  });

  it("keeps only keys that are whole numbers", () => {
    expect(orderedIds({ "1a": 1, a1: 1, "7": 1 }, undefined)).toEqual([7]);
  });

  it("ranks by position in attributeOrder, not by id", () => {
    expect(orderedIds({ "1": 1, "2": 1, "3": 1 }, [3, 1, 2])).toEqual([3, 1, 2]);
  });
});

describe("checkWidgetArgs", () => {
  const code = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      return [(error as VrmError).code, (error as VrmError).message];
    }
    return "ok";
  };

  it("requires attributeCodes for Graph and refuses them elsewhere", () => {
    expect(
      code(() => {
        checkWidgetArgs({ locationPrecision: "none", widget: "Graph" });
      })
    ).toEqual([
      "bad_request",
      'Invalid vrm_get_widget arguments: widget Graph needs attributeCodes (for example ["SOC", "V"])'
    ]);
    expect(
      code(() => {
        checkWidgetArgs({ locationPrecision: "none", widget: "Status", attributeCodes: ["V"] });
      })
    ).toEqual([
      "bad_request",
      "Invalid vrm_get_widget arguments: attributeCodes only applies to widget Graph, not Status"
    ]);
    expect(
      code(() => {
        checkWidgetArgs({ locationPrecision: "none", widget: "Graph", attributeCodes: ["V"] });
      })
    ).toBe("ok");
    expect(
      code(() => {
        checkWidgetArgs({ locationPrecision: "none", widget: "Status" });
      })
    ).toBe("ok");
  });

  it("requires start before end when both are given", () => {
    expect(
      code(() => {
        checkWidgetArgs({ locationPrecision: "none", widget: "Status", start: 10, end: 10 });
      })
    ).toEqual(["bad_request", "Invalid vrm_get_widget arguments: start must be before end"]);
    expect(
      code(() => {
        checkWidgetArgs({ locationPrecision: "none", widget: "Status", start: 9, end: 10 });
      })
    ).toBe("ok");
    expect(
      code(() => {
        checkWidgetArgs({ locationPrecision: "none", widget: "Status", start: 10 });
      })
    ).toBe("ok");
    expect(
      code(() => {
        checkWidgetArgs({ locationPrecision: "none", widget: "Status", end: 10 });
      })
    ).toBe("ok");
  });

  it("throws VrmError so the registry maps it to the error contract", () => {
    expect(() => {
      checkWidgetArgs({ locationPrecision: "none", widget: "Graph" });
    }).toThrow(VrmError);
  });
});

describe("location privacy (ADR-005)", () => {
  const record = (
    code: string,
    rawValue: number | string | null,
    unit: string | null,
    description: string | null
  ): WidgetRecord => ({
    idDataAttribute: 1,
    code,
    description,
    formattedValue: rawValue === null ? null : `${rawValue} ${unit ?? ""}`.trim(),
    rawValue,
    unit,
    ts: null,
    endTs: null
  });
  const lat = record("lt", 44.715512, "LAT", "Latitude");
  const lon = record("lg", -2.109381, "LNG", "Longitude");
  const alt = record("x", 12.5, "m", "Altitude");
  const volts = record("V", 13.39, "V", "Voltage");
  const latSeries: WidgetSeries = {
    idDataAttribute: 4,
    code: "lt",
    description: "Latitude",
    unit: "LAT",
    pointsTotal: 2,
    points: [
      { ts: "2026-12-07T12:00:00+00:00", value: 44.715512 },
      { ts: "2026-12-07T12:01:00+00:00", value: null }
    ]
  };
  const voltSeries: WidgetSeries = { ...latSeries, code: "V", description: "Voltage", unit: "V" };

  it("drops every location attribute at none", () => {
    expect(applyLocationPolicy([lat, lon, alt, volts], [latSeries, voltSeries], "none")).toEqual({
      records: [volts],
      series: [voltSeries],
      affected: 4,
      withheld: 0
    });
  });

  it("rounds latitude and longitude to 2 decimals and drops the rest at city", () => {
    const out = applyLocationPolicy(
      [lat, lon, alt, volts, record("lt", "n/a", null, null)],
      [latSeries, voltSeries],
      "city"
    );
    expect(out.records.map((one) => [one.code, one.rawValue, one.formattedValue])).toEqual([
      ["lt", 44.72, "44.72"],
      ["lg", -2.11, "-2.11"],
      ["V", 13.39, "13.39 V"],
      ["lt", null, null]
    ]);
    expect(out.series[0]?.points.map((point) => point.value)).toEqual([44.72, null]);
    expect(out.series[1]).toBe(voltSeries);
    expect(out.affected).toBe(5);
  });

  it("also trusts the attribute metadata, so an innocent-looking value cannot carry a position", () => {
    const disguised = record("q", 44.715512, null, null);
    const out = applyLocationPolicy([disguised, volts], [], "none", (id) => (id === 1 ? "latitude" : null));
    expect(out).toEqual({ records: [], series: [], affected: 2, withheld: 0 });
    expect(applyLocationPolicy([disguised], [], "none")).toEqual({
      records: [disguised],
      series: [],
      affected: 0,
      withheld: 0
    });
  });

  it("keeps everything at exact", () => {
    expect(applyLocationPolicy([lat, volts], [latSeries], "exact")).toEqual({
      records: [lat, volts],
      series: [latSeries],
      affected: 0,
      withheld: 0
    });
  });

  it("says in the note how many location attributes were held back", () => {
    const data = raw(
      {
        "4": { code: "lt", rawValue: 44.715512 },
        "5": { code: "lg", rawValue: -2.109381 },
        "47": { code: "V", rawValue: 13.4, dataAttributeName: "Voltage" }
      },
      { meta: { "4": { code: "lt" }, "5": { code: "lg" } } }
    );
    expect(toWidgetDto(data, options({ locationPrecision: "none" })).note).toBe(
      "2 location attribute(s) hidden because VRM_LOCATION_PRECISION is none (the default)."
    );
    expect(toWidgetDto(data, options({ locationPrecision: "city" })).note).toBe(
      "2 location attribute(s) rounded to about 1 km or hidden because VRM_LOCATION_PRECISION is city."
    );
    expect(toWidgetDto(data, options({ locationPrecision: "exact" })).note).toBeNull();
    expect(
      toWidgetDto(
        raw({ "4": { code: "lt", rawValue: 44.7 } }, { meta: { "4": { code: "lt" } } }),
        options({ locationPrecision: "none" })
      ).note
    ).toBe(
      "VRM returned no values for this device instance and time range. 1 location attribute(s) hidden because VRM_LOCATION_PRECISION is none (the default)."
    );
  });

  it("withholds attributes VRM sent without metadata below exact, and counts them (fail closed)", () => {
    const data = raw(
      {
        "4": [[1796600000, 44.715512]],
        "5": { code: "q", rawValue: 2.5 },
        "6": { code: "w", rawValue: 1, dataAttributeName: "Weight" },
        "7": [[1796600000, 13.4]]
      },
      { meta: { "7": { code: "V", description: "Voltage", formatWithUnit: "%.2F V" } } }
    );
    for (const locationPrecision of ["none", "city"] as const) {
      const dto = toWidgetDto(data, options({ widget: "Graph", locationPrecision }));
      expect(dto.series.map((one) => one.code)).toEqual(["V"]);
      expect(dto.records.map((one) => one.code)).toEqual(["w"]);
      expect(dto.note).toBe(
        "2 attribute(s) without VRM metadata withheld: they could be location data, which needs VRM_LOCATION_PRECISION=exact."
      );
    }
    const exact = toWidgetDto(data, options({ widget: "Graph" }));
    expect([exact.series.length, exact.records.length, exact.note]).toEqual([2, 2, null]);
    expect(applyLocationPolicy([], [], "none", undefined, () => false)).toEqual({
      records: [],
      series: [],
      affected: 0,
      withheld: 0
    });
  });

  it("property: lt/lg series with randomly missing metadata never output a coordinate at none or city", () => {
    const coordinate = fc.integer({ min: 1_000_000, max: 89_999_999 }).map((n) => (n * 10 + 3) / 10_000_000);
    const series = fc.record({
      code: fc.constantFrom("lt", "lg", "LT", "Lg"),
      value: coordinate,
      withMeta: fc.boolean(),
      alias: fc.constantFrom("lt", "pos1", "x", "")
    });
    fc.assert(
      fc.property(
        fc.array(series, { minLength: 1, maxLength: 6 }),
        fc.constantFrom("none" as const, "city" as const),
        (all, locationPrecision) => {
          const data: Record<string, unknown> = {};
          const meta: Record<string, unknown> = {};
          all.forEach((one, index) => {
            const key = String(index + 1);
            data[key] = [
              [1796600000, one.value],
              [1796600060, one.value]
            ];
            // With metadata VRM names the attribute; without it the series arrives under a bare id.
            if (one.withMeta) meta[key] = { code: one.code };
          });
          const dto = toWidgetDto(raw(data, { meta }), options({ widget: "Graph", locationPrecision }));
          const json = JSON.stringify(dto);
          for (const one of all) expect(json).not.toContain(String(one.value));
          // At city, a coordinate may only appear rounded to 2 decimals.
          for (const point of dto.series.flatMap((s) => s.points)) {
            if (point.value !== null) expect(Math.round(point.value * 100) / 100).toBe(point.value);
          }
        }
      )
    );
  });

  it("never returns raw below exact precision, even if asked", () => {
    const data = raw({ "4": { code: "lt", rawValue: 44.715512 } });
    for (const locationPrecision of ["none", "city"] as const) {
      expect(toWidgetDto(data, options({ includeRaw: true, locationPrecision })).raw).toBeNull();
    }
  });

  it("checkWidgetArgs refuses location attribute codes and includeRaw below exact precision", () => {
    const fails = (args: Parameters<typeof checkWidgetArgs>[0]) => {
      try {
        checkWidgetArgs(args);
        return null;
      } catch (error) {
        return (error as VrmError).message;
      }
    };
    expect(fails({ widget: "Graph", attributeCodes: ["SOC", "LT", "lg"], locationPrecision: "none" })).toBe(
      "Invalid vrm_get_widget arguments: attributeCodes LT, lg are location data; VRM_LOCATION_PRECISION is none, use vrm_get_site_location instead"
    );
    expect(fails({ widget: "Graph", attributeCodes: ["lt"], locationPrecision: "city" })).toMatch(/is city/);
    expect(fails({ widget: "Graph", attributeCodes: ["lt"], locationPrecision: "exact" })).toBeNull();
    expect(fails({ widget: "Graph", attributeCodes: ["SOC"], locationPrecision: "none" })).toBeNull();
    expect(fails({ widget: "Status", includeRaw: true, locationPrecision: "none" })).toBe(
      "Invalid vrm_get_widget arguments: includeRaw needs VRM_LOCATION_PRECISION=exact (it is none): raw VRM payloads can contain GPS coordinates"
    );
    expect(fails({ widget: "Status", includeRaw: true, locationPrecision: "city" })).toMatch(/it is city/);
    expect(fails({ widget: "Status", includeRaw: false, locationPrecision: "none" })).toBeNull();
    expect(fails({ widget: "Status", includeRaw: true, locationPrecision: "exact" })).toBeNull();
  });

  it("property: at precision none no injected coordinate reaches the output, in any widget shape", () => {
    // Coordinates with 7 decimals: specific enough that they can only appear if they leaked.
    const coordinate = fc.integer({ min: 1_000_000, max: 89_999_999 }).map((n) => (n * 10 + 3) / 10_000_000);
    const marker = fc.oneof(
      fc.constantFrom("lt", "LG", "Lat", "longitude", "Altitude", "speed", "course").map((code) => ({ code })),
      fc.constantFrom("%.5F LAT", "%.5F LNG").map((formatWithUnit) => ({ code: "q", formatWithUnit })),
      fc
        .constantFrom("Latitude", "Longitude", "GPS altitude")
        .map((dataAttributeName) => ({ code: "q", dataAttributeName }))
    );
    const located = fc.tuple(marker, coordinate, fc.constantFrom("value", "graph", "states"));
    const benign = fc.tuple(fc.integer({ min: 0, max: 100 }), fc.constantFrom("value", "graph"));
    fc.assert(
      fc.property(
        fc.array(located, { minLength: 1, maxLength: 8 }),
        fc.array(benign, { maxLength: 5 }),
        fc.boolean(),
        (leaks, plain, wantRaw) => {
          const data: Record<string, unknown> = {};
          const meta: Record<string, unknown> = {};
          let id = 1;
          for (const [mark, value, shape] of leaks) {
            const key = String(id++);
            const m = mark as { code: string; formatWithUnit?: string; dataAttributeName?: string };
            meta[key] = {
              code: m.code,
              description: m.dataAttributeName ?? null,
              formatWithUnit: m.formatWithUnit ?? null
            };
            data[key] =
              shape === "value"
                ? { ...m, rawValue: String(value), formattedValue: `${value} LAT`, secondsAgo: 1 }
                : shape === "graph"
                  ? [[1796600000, value]]
                  : { "0": { "0": String(value), "1": 1796600000, "2": null } };
          }
          for (const [value, shape] of plain) {
            data[String(id++)] = shape === "value" ? { code: "V", rawValue: value } : [[1796600000, value]];
          }
          const response = raw(data, { meta, nested: { deep: { lt: leaks.map(([, value]) => value) } } });
          const dto = toWidgetDto(
            response,
            options({ widget: "Graph", includeRaw: wantRaw, locationPrecision: "none" })
          );
          const json = JSON.stringify(dto);
          for (const [, value] of leaks) expect(json).not.toContain(String(value));
          expect(dto.raw).toBeNull();
        }
      )
    );
  });

  it("property: checkWidgetArgs refuses includeRaw at none and city for any widget", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("Status" as const, "Graph" as const, "BatterySummary" as const),
        fc.constantFrom<LocationPrecision>("none", "city"),
        (widget, locationPrecision) => {
          expect(() => {
            checkWidgetArgs({
              widget,
              attributeCodes: widget === "Graph" ? ["SOC"] : undefined,
              includeRaw: true,
              locationPrecision
            });
          }).toThrow(/includeRaw needs VRM_LOCATION_PRECISION=exact/);
        }
      )
    );
  });
});
