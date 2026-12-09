import { fc, test as propTest } from "@fast-check/vitest";
import { describe, expect, it } from "vitest";
import { loadFixture } from "../../test/support/fixtures.js";
import { expectedBasis } from "../../test/support/zone.js";
import { formatLocalIso } from "../time.js";
import { writeCsv } from "./csv.js";
import {
  localIso,
  MAX_HEADER_ROWS,
  parseCell,
  parseReportCsv,
  parseWallTime,
  parseZoneLabel,
  zonedWallTimeToEpochMs
} from "./report.js";
import type { ReportTable } from "./report.js";

const table = (text: string): ReportTable => {
  const result = parseReportCsv(text);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

describe("parseReportCsv on live Reports API files", () => {
  it("reads a kwh report: 2 header rows, units, zone and blank cells as null", () => {
    const fixture = loadFixture("reports", "download-kwh-csv");
    expect(fixture.provenance.kind).toBe("demo-live");
    const parsed = table(fixture.body as string);
    expect(parsed.headerRows).toBe(2);
    expect(parsed.timeZone).toBe("Africa/Casablanca");
    expect(parsed.timeZoneLabel).toBe("Africa/Casablanca (+00:00)");
    expect(parsed.offsetMinutes).toBe(0);
    // The written +00:00 wins either way; whether the runtime zone agrees depends on its tzdata.
    expect(parsed.timeBasis).toBe(expectedBasis("Africa/Casablanca", 0, Date.UTC(2026, 11, 4, 17, 45)));
    expect(parsed.columns).toHaveLength(11);
    expect(parsed.columns[0]).toEqual({ index: 0, group: null, name: "Solar Yield (delta)", unit: "kWh" });
    expect(parsed.columns[10]).toEqual({ index: 10, group: null, name: "Gas", unit: "m3" });
    expect(parsed.rows).toHaveLength(16);
    expect(parsed.rows[0]).toEqual({
      local: "2026-12-04 17:45:00",
      epochMs: Date.UTC(2026, 11, 4, 17, 45),
      localIso: "2026-12-04T17:45:00+00:00",
      values: [null, null, null, null, null, null, 0.07, null, null, null, null]
    });
    expect(parsed.raggedRows).toBe(0);
  });

  it("reads a log report: 3 header rows with device groups, text and numeric cells", () => {
    const parsed = table(loadFixture("reports", "download-log-csv").body as string);
    expect(parsed.headerRows).toBe(3);
    expect(parsed.columns).toHaveLength(130);
    expect(parsed.columns[0]).toEqual({ index: 0, group: "Gateway [0]", name: "VRM Log time offset", unit: "s" });
    expect(parsed.columns[11]).toEqual({ index: 11, group: "VE.Bus System [257]", name: "Phase rotation", unit: null });
    expect(parsed.columns[12]).toMatchObject({ name: "Input voltage phase 1", unit: "V" });
    expect(parsed.rows).toHaveLength(12);
    const first = parsed.rows[0] as ReportTable["rows"][number];
    expect(first.local).toBe("2026-12-05 17:25:48");
    expect(first.values.slice(0, 13)).toEqual([
      1,
      "Not active",
      "Off",
      "No error",
      92,
      0,
      "Open",
      "Open",
      0,
      null,
      null,
      "Ok",
      232.3
    ]);
    expect(parsed.rows.every((row) => row.values.length === 130)).toBe(true);
  });

  it("reads a header-only file as a table without rows", () => {
    const parsed = table("Site ID,Alarm ID,Started\n\n");
    expect(parsed).toMatchObject({
      headerRows: 1,
      rows: [],
      timeZone: null,
      offsetMinutes: null,
      timeZoneLabel: null,
      timeBasis: "utc"
    });
    expect(parsed.columns.map((column) => column.name)).toEqual(["Alarm ID", "Started"]);
  });
});

describe("parseReportCsv layout rules", () => {
  it("pads short rows with null, cuts long rows and counts both", () => {
    const parsed = table(
      "timestamp,a,b\nUTC,W,V\n2026-01-01 00:00:00,1\n2026-01-01 00:15:00,1,2,3\n2026-01-01 00:30:00,1,2"
    );
    expect(parsed.rows.map((row) => row.values)).toEqual([
      [1, null],
      [1, 2],
      [1, 2]
    ]);
    expect(parsed.raggedRows).toBe(2);
  });

  it("names unnamed columns by position and treats a long last row as names, not units", () => {
    const parsed = table("timestamp,Battery [512],\nUTC,State of charge,\n2026-01-01 00:00,50,");
    expect(parsed.columns).toEqual([
      { index: 0, group: "Battery [512]", name: "State of charge", unit: null },
      { index: 1, group: null, name: "column 2", unit: null }
    ]);
  });

  it("takes the width from the widest row when there is no header", () => {
    const parsed = table("2026-01-01 00:00,1\n2026-01-01 00:15,1,2");
    expect(parsed.headerRows).toBe(0);
    expect(parsed.columns.map((column) => column.name)).toEqual(["column 1", "column 2"]);
    expect(parsed.rows.map((row) => [row.epochMs, row.values])).toEqual([
      [Date.UTC(2026, 0, 1), [1, null]],
      [Date.UTC(2026, 0, 1, 0, 15), [1, 2]]
    ]);
  });

  it("keeps a row whose time cannot be read, with a null instant", () => {
    const parsed = table("timestamp,a\n2026-01-01 00:00,1\ntotal,5");
    expect(parsed.rows[1]).toEqual({ local: "total", epochMs: null, localIso: null, values: [5] });
  });

  it("converts rows with the IANA zone, DST included, when it agrees with the written offset", () => {
    const parsed = table(
      "timestamp,x\nEurope/Amsterdam (+01:00),kWh\n2026-03-29 01:30:00,1\n2026-03-29 03:30:00,2\n2026-07-01 12:00:00,3"
    );
    expect(parsed.timeBasis).toBe("zone");
    expect(parsed.rows.map((row) => [row.epochMs, row.localIso])).toEqual([
      [Date.UTC(2026, 2, 29, 0, 30), "2026-03-29T01:30:00+01:00"],
      [Date.UTC(2026, 2, 29, 1, 30), "2026-03-29T03:30:00+02:00"],
      [Date.UTC(2026, 6, 1, 10, 0), "2026-07-01T12:00:00+02:00"]
    ]);
  });

  it("uses the IANA zone when no offset is written", () => {
    const parsed = table("timestamp,x\nEurope/Amsterdam,kWh\n2026-07-01 12:00:00,3");
    expect([parsed.timeBasis, parsed.rows[0]?.epochMs]).toEqual(["zone", Date.UTC(2026, 6, 1, 10, 0)]);
    expect(table("timestamp,x\nEurope/Amsterdam (+01:00),kWh").timeBasis).toBe("zone");
  });

  it("uses the written offset when the zone is unknown or disagrees, and UTC without a label", () => {
    const unknown = table("timestamp,x\nMars/Olympus (-03:30),W\n2026-01-01 00:00,1");
    expect([unknown.timeBasis, unknown.rows[0]?.epochMs, unknown.rows[0]?.localIso]).toEqual([
      "offset",
      Date.UTC(2026, 0, 1, 3, 30),
      "2026-01-01T00:00:00-03:30"
    ]);
    const disagrees = table("timestamp,x\nEurope/Amsterdam (+05:00),W\n2026-01-01 05:00,1");
    expect([disagrees.timeBasis, disagrees.rows[0]?.epochMs]).toEqual(["offset", Date.UTC(2026, 0, 1)]);
    const bare = table("timestamp,x\nlocal,W\n2026-01-01 00:00,1");
    expect([bare.timeBasis, bare.rows[0]?.epochMs, bare.rows[0]?.localIso]).toEqual([
      "utc",
      Date.UTC(2026, 0, 1),
      "2026-01-01T00:00:00+00:00"
    ]);
  });

  it("accepts decimal commas only with a semicolon or tab delimiter", () => {
    const semicolon = table("timestamp;a;b\nUTC;kWh;kWh\n2026-01-01 00:00:00;12,5;1.234");
    expect(semicolon.delimiter).toBe(";");
    expect(semicolon.rows[0]?.values).toEqual([12.5, 1.234]);
    const comma = table('timestamp,a\nUTC,kWh\n2026-01-01 00:00:00,"1,234"');
    expect(comma.rows[0]?.values).toEqual(["1,234"]);
  });

  it("returns typed errors instead of throwing", () => {
    expect(parseReportCsv("")).toEqual({ ok: false, error: { code: "empty", message: "the report has no rows" } });
    expect(parseReportCsv('timestamp,"a\n')).toMatchObject({ ok: false, error: { code: "unterminated_quote" } });
    const tall = Array.from({ length: MAX_HEADER_ROWS + 1 }, (_, index) => `h${index},x`).join("\n");
    expect(parseReportCsv(`${tall}\n2026-01-01 00:00,1`)).toEqual({
      ok: false,
      error: {
        code: "too_many_header_rows",
        message: "found 5 rows before the first timestamped row; at most 4 are expected",
        line: 5
      }
    });
    expect(parseReportCsv(Array.from({ length: MAX_HEADER_ROWS }, () => "h,x").join("\n")).ok).toBe(true);
  });
});

describe("parseWallTime", () => {
  it("reads date and time with or without seconds and a T separator", () => {
    expect(parseWallTime(" 2026-12-04 17:45:09 ")).toEqual({
      year: 2026,
      month: 12,
      day: 4,
      hour: 17,
      minute: 45,
      second: 9
    });
    expect(parseWallTime("2026-12-04T17:45")).toEqual({
      year: 2026,
      month: 12,
      day: 4,
      hour: 17,
      minute: 45,
      second: 0
    });
  });

  it("rejects impossible or malformed values", () => {
    for (const text of [
      "2026-02-30 00:00",
      "2026-13-01 00:00",
      "2026-12-04 24:00",
      "2026-12-04 23:60",
      "2026-12-04 23:59:60",
      "2026-12-04",
      "x2026-12-04 00:00",
      "2026-12-04 00:00x",
      ""
    ]) {
      expect(parseWallTime(text), text).toBeUndefined();
    }
    expect(parseWallTime("2026-12-04 23:59:59")).toEqual({
      year: 2026,
      month: 12,
      day: 4,
      hour: 23,
      minute: 59,
      second: 59
    });
  });
});

describe("parseZoneLabel", () => {
  it("reads an IANA zone with an offset, a bare zone and UTC", () => {
    expect(parseZoneLabel(" Australia/Lord_Howe (+10:30) ")).toEqual({
      label: "Australia/Lord_Howe (+10:30)",
      timeZone: "Australia/Lord_Howe",
      offsetMinutes: 630
    });
    expect(parseZoneLabel("America/St_Johns (-03:30)")?.offsetMinutes).toBe(-210);
    expect(parseZoneLabel("Europe/Paris")).toEqual({
      label: "Europe/Paris",
      timeZone: "Europe/Paris",
      offsetMinutes: null
    });
    expect(parseZoneLabel("UTC")).toEqual({ label: "UTC", timeZone: "UTC", offsetMinutes: null });
    expect(parseZoneLabel("(+02:00)")).toEqual({ label: "(+02:00)", timeZone: null, offsetMinutes: 120 });
  });

  it("returns undefined for cells that are not zone labels", () => {
    for (const cell of ["timestamp", "", "Nowhere/Land", "EST5EDT x", "Mars/Olympus (+1:00)"]) {
      expect(parseZoneLabel(cell), cell).toBeUndefined();
    }
  });
});

describe("localIso", () => {
  it("formats an instant with an offset, including negative and half-hour offsets", () => {
    expect(localIso(Date.UTC(2026, 0, 1, 12, 0, 5), 0)).toBe("2026-01-01T12:00:05+00:00");
    expect(localIso(Date.UTC(2026, 0, 1, 12), 345)).toBe("2026-01-01T17:45:00+05:45");
    expect(localIso(Date.UTC(2026, 0, 1, 12), -210)).toBe("2026-01-01T08:30:00-03:30");
    expect(localIso(Date.UTC(2026, 0, 1, 12), -600)).toBe("2026-01-01T02:00:00-10:00");
  });
});

describe("parseCell", () => {
  it("maps blanks to null, numbers to numbers and keeps other text", () => {
    expect(parseCell("  ", false)).toBeNull();
    expect(parseCell(" -0.50 ", false)).toBe(-0.5);
    expect(parseCell("+3", false)).toBe(3);
    expect(parseCell(".5", false)).toBe(0.5);
    expect(parseCell("1e3", false)).toBe(1000);
    expect(parseCell("2E-2", false)).toBe(0.02);
    expect(parseCell("Ok", false)).toBe("Ok");
    expect(parseCell("12,5", false)).toBe("12,5");
    expect(parseCell("12,5", true)).toBe(12.5);
    expect(parseCell("1,2,3", true)).toBe("1,2,3");
    expect(parseCell("1e999", false)).toBe("1e999");
    expect(parseCell("0x10", false)).toBe("0x10");
    expect(parseCell("1.", false)).toBe("1.");
    expect(parseCell("x1", false)).toBe("x1");
    expect(parseCell("1x", false)).toBe("1x");
  });
});

const ZONES = [
  "UTC",
  "Europe/Amsterdam",
  "America/Santiago",
  "Australia/Lord_Howe",
  "Pacific/Chatham",
  "America/St_Johns"
];

describe("zonedWallTimeToEpochMs", () => {
  const wallOf = (epochMs: number, zone: string) =>
    parseWallTime(formatLocalIso(epochMs, zone).slice(0, 19)) as NonNullable<ReturnType<typeof parseWallTime>>;

  propTest.prop(
    [fc.integer({ min: Date.UTC(2020, 0, 1) / 1000, max: Date.UTC(2035, 0, 1) / 1000 }), fc.constantFrom(...ZONES)],
    { numRuns: 400 }
  )("maps a wall time back to the earliest instant that shows it", (seconds, zone) => {
    const instant = seconds * 1000;
    const back = zonedWallTimeToEpochMs(wallOf(instant, zone), zone);
    expect(back).toBeLessThanOrEqual(instant);
    expect(formatLocalIso(back, zone).slice(0, 19)).toBe(formatLocalIso(instant, zone).slice(0, 19));
  });

  it("takes the first of a repeated hour and steps over a skipped one", () => {
    // Europe/Amsterdam: 2026-10-25 02:30 occurs at 00:30Z and 01:30Z; 2026-03-29 02:30 never occurs.
    expect(
      zonedWallTimeToEpochMs({ year: 2026, month: 10, day: 25, hour: 2, minute: 30, second: 0 }, "Europe/Amsterdam")
    ).toBe(Date.UTC(2026, 9, 25, 0, 30));
    expect(
      zonedWallTimeToEpochMs({ year: 2026, month: 3, day: 29, hour: 2, minute: 30, second: 0 }, "Europe/Amsterdam")
    ).toBe(Date.UTC(2026, 2, 29, 1, 30));
  });

  it("takes the second of a repeated hour when the first is not after the previous row", () => {
    const wall = { year: 2026, month: 10, day: 25, hour: 2, minute: 30, second: 0 };
    const first = Date.UTC(2026, 9, 25, 0, 30);
    const second = Date.UTC(2026, 9, 25, 1, 30);
    expect(zonedWallTimeToEpochMs(wall, "Europe/Amsterdam", first - 1)).toBe(first);
    expect(zonedWallTimeToEpochMs(wall, "Europe/Amsterdam", first)).toBe(second);
    expect(zonedWallTimeToEpochMs(wall, "Europe/Amsterdam", second + 60_000)).toBe(second);
    // A wall time that occurs once is never moved, whatever came before.
    const once = { ...wall, hour: 4 };
    expect(zonedWallTimeToEpochMs(once, "Europe/Amsterdam", Date.UTC(2027, 0, 1))).toBe(Date.UTC(2026, 9, 25, 3, 30));
  });
});

describe("parseReportCsv over a fall-back day (regression WS2 F3)", () => {
  it("gives the repeated hour's second pass later instants at +01:00", () => {
    // Europe/Amsterdam 2026-10-25: 03:00 CEST becomes 02:00 CET, so 02:00 to 02:45 occur twice.
    const walls = [
      "2026-10-25 01:45:00",
      "2026-10-25 02:00:00",
      "2026-10-25 02:15:00",
      "2026-10-25 02:30:00",
      "2026-10-25 02:45:00",
      "2026-10-25 02:00:00",
      "2026-10-25 02:15:00",
      "2026-10-25 02:30:00",
      "2026-10-25 02:45:00",
      "2026-10-25 03:00:00"
    ];
    const csv = `timestamp,Grid to consumers\nEurope/Amsterdam (+02:00),kWh\n${walls.map((wall, index) => `${wall},${index}`).join("\n")}\n`;
    const parsed = table(csv);
    expect(parsed.timeBasis).toBe("zone");
    const instants = parsed.rows.map((row) => row.epochMs as number);
    expect(instants.every((instant, index) => index === 0 || instant > (instants[index - 1] as number))).toBe(true);
    expect(instants.slice(1).map((instant, index) => instant - (instants[index] as number))).toEqual(
      Array.from({ length: 9 }, () => 15 * 60_000)
    );
    expect(parsed.rows.map((row) => row.localIso)).toEqual([
      "2026-10-25T01:45:00+02:00",
      "2026-10-25T02:00:00+02:00",
      "2026-10-25T02:15:00+02:00",
      "2026-10-25T02:30:00+02:00",
      "2026-10-25T02:45:00+02:00",
      "2026-10-25T02:00:00+01:00",
      "2026-10-25T02:15:00+01:00",
      "2026-10-25T02:30:00+01:00",
      "2026-10-25T02:45:00+01:00",
      "2026-10-25T03:00:00+01:00"
    ]);
  });

  it("keeps the first pass when a row without a time sits between", () => {
    const csv =
      "timestamp,v\nEurope/Amsterdam (+02:00),kWh\n2026-10-25 02:30:00,1\nnot a time,2\n2026-10-25 02:45:00,3\n";
    expect(table(csv).rows.map((row) => row.localIso)).toEqual([
      "2026-10-25T02:30:00+02:00",
      null,
      "2026-10-25T02:45:00+02:00"
    ]);
  });
});

const word = fc.stringMatching(/^[A-Za-z][A-Za-z ]{0,10}$/);
const value = fc.oneof(
  fc.constant(""),
  fc.integer({ min: -100000, max: 100000 }).map(String),
  fc.constantFrom("Ok", "No alarm", "Inverting")
);

describe("parseReportCsv properties", () => {
  propTest.prop(
    [
      fc
        .integer({ min: 1, max: 6 })
        .chain((width) =>
          fc.tuple(
            fc.array(word, { minLength: width, maxLength: width }),
            fc.array(fc.array(value, { minLength: width, maxLength: width }), { maxLength: 6 })
          )
        )
    ],
    { numRuns: 300 }
  )("round-trips generated tables: names, blanks as null, numbers as numbers", ([names, cells]) => {
    const start = Date.UTC(2026, 0, 1);
    const text = writeCsv([
      ["timestamp", ...names],
      ["UTC", ...names.map(() => "kWh")],
      ...cells.map((row, index) => [
        new Date(start + index * 900_000).toISOString().slice(0, 19).replace("T", " "),
        ...row
      ])
    ]);
    const parsed = table(text);
    expect(parsed.columns.map((column) => [column.name, column.unit])).toEqual(
      names.map((name) => [name.trim(), "kWh"])
    );
    expect(parsed.rows.map((row) => row.epochMs)).toEqual(cells.map((_, index) => start + index * 900_000));
    expect(parsed.rows.map((row) => row.values)).toEqual(
      cells.map((row) => row.map((cell) => (cell === "" ? null : /^-?\d+$/.test(cell) ? Number(cell) : cell)))
    );
  });

  propTest.prop([fc.string({ unit: fc.constantFrom("2026-01-01 00:00", ",", ";", "\n", '"', "a", "1", " ", "UTC") })], {
    numRuns: 500
  })("never throws, and every row has one value per column", (text) => {
    const result = parseReportCsv(text);
    if (result.ok) {
      for (const row of result.value.rows) expect(row.values).toHaveLength(result.value.columns.length);
    } else {
      expect(["empty", "unterminated_quote", "too_many_header_rows"]).toContain(result.error.code);
    }
  });
});
