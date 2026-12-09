import { fc, test as propTest } from "@fast-check/vitest";
import { describe, expect, it } from "vitest";
import { loadFixture } from "../../test/support/fixtures.js";
import { expectedBasis, localIsoIn } from "../../test/support/zone.js";
import { parseReportCsv } from "../csv/report.js";
import { splitAttachments } from "../registry-attachments.js";
import { VrmError } from "../vrm/errors.js";
import { MIME_TYPES, ProductionReportResponse } from "../vrm/endpoints/reports.js";
import {
  ALARM_FIELD_LIMIT,
  assertLogFormat,
  columnAction,
  COORDINATES_WITHHELD,
  hasLocationCode,
  isLocationKey,
  keyWords,
  locationNote,
  personKind,
  withheldColumns,
  ALARM_TEXT_LIMIT,
  AlarmsReportDto,
  DownloadDto,
  EMAILED_NOTE,
  ProductionReportDto,
  assertReportSpan,
  selectColumns,
  summarise,
  toAlarmRow,
  toAlarmsReportDto,
  reportUri,
  toDownloadResult,
  toProductionReportDto,
  toTableDto
} from "./reports.js";
import { maskName } from "./pii.js";
import { toRangeDto } from "./stats.js";
import type { ReportTable } from "../csv/report.js";
import type { DownloadContext } from "./reports.js";

const DAY = 86_400_000;
const RANGE = toRangeDto(
  { startMs: Date.UTC(2026, 11, 4), endMs: Date.UTC(2026, 11, 7), preset: null },
  "Africa/Casablanca",
  "site"
);
const CONTEXT: DownloadContext = {
  idSite: 219742,
  type: "kwh",
  format: "csv",
  range: RANGE,
  detail: "summary",
  columns: undefined,
  maxRows: 100,
  precision: "none"
};
const encode = (text: string) => new TextEncoder().encode(text);
const csvFixture = (name: string) => loadFixture("reports", name).body as string;
const parsed = (text: string): ReportTable => {
  const result = parseReportCsv(text);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

describe("assertReportSpan", () => {
  it("allows exactly 365 days and rejects more, before any request", () => {
    expect(() => {
      assertReportSpan({ startMs: 0, endMs: 365 * DAY, preset: null });
    }).not.toThrow();
    let error: unknown;
    try {
      assertReportSpan({ startMs: 0, endMs: 365 * DAY + 1000, preset: null });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(VrmError);
    expect(error).toMatchObject({
      code: "bad_request",
      why: "365 days 1 minute requested; the VRM Reports API allows at most 365 days"
    });
  });
});

describe("selectColumns and summarise", () => {
  const log = parsed(csvFixture("download-log-csv"));

  it("selects by case-insensitive substrings of group and name", () => {
    expect(selectColumns(log, undefined)).toHaveLength(130);
    const picked = selectColumns(log, ["battery monitor", "STATE OF CHARGE"]);
    // The 16 "Battery Monitor [288]" columns; the only "State of charge" column is among them.
    expect(picked).toEqual(Array.from({ length: 16 }, (_, offset) => 49 + offset));
    for (const index of picked) {
      const column = log.columns[index] as ReportTable["columns"][number];
      expect(`${column.group ?? ""} ${column.name}`.toLowerCase()).toMatch(/battery monitor|state of charge/);
    }
    expect(selectColumns(log, ["no such column"])).toEqual([]);
    const bare = parsed("timestamp,Soc\n2026-01-01 00:00,1");
    expect(selectColumns(bare, ["soc"])).toEqual([0]);
  });

  it("summarises numbers, counts non-blank cells and keeps the last one", () => {
    expect(summarise([null, 1, "x", 3.33333, null])).toEqual({
      count: 3,
      min: 1,
      max: 3.333,
      mean: 2.167,
      last: 3.33333
    });
    expect(summarise(["On", null, "Off"])).toEqual({ count: 2, min: null, max: null, mean: null, last: "Off" });
    expect(summarise([])).toEqual({ count: 0, min: null, max: null, mean: null, last: null });
  });
});

describe("toTableDto", () => {
  it("summary returns columns and per-column statistics but no rows", () => {
    const table = toTableDto(parsed(csvFixture("download-kwh-csv")), CONTEXT);
    expect(table).toMatchObject({
      timeZone: "Africa/Casablanca",
      timeZoneLabel: "Africa/Casablanca (+00:00)",
      timeBasis: expectedBasis("Africa/Casablanca", 0, Date.UTC(2026, 11, 4, 17, 45)),
      totalRows: 16,
      rowsReturned: 0,
      truncated: false,
      raggedRows: 0,
      rows: []
    });
    expect(table.columns[6]).toEqual({ index: 6, group: null, name: "Battery to consumers", unit: "kWh" });
    expect(table.summary[6]).toMatchObject({ index: 6, count: 16 });
    expect(table.summary[0]).toEqual({ index: 0, count: 0, min: null, max: null, mean: null, last: null });
  });

  it("full returns rows up to maxRows with UTC and local times, re-indexed to the kept columns", () => {
    const table = toTableDto(parsed(csvFixture("download-log-csv")), {
      detail: "full",
      columns: ["Battery Monitor"],
      maxRows: 5,
      precision: "none"
    });
    expect(table).toMatchObject({ totalRows: 12, rowsReturned: 5, truncated: true });
    expect(table.columns.map((column) => column.index)).toEqual(table.columns.map((_, position) => position));
    expect(table.columns.every((column) => column.group === "Battery Monitor [288]")).toBe(true);
    expect(table.rows[0]?.ts).toBe("2026-12-05T17:25:48+00:00");
    expect(table.rows[0]?.values).toHaveLength(table.columns.length);
    expect(table.summary).toHaveLength(table.columns.length);
  });

  it("is not truncated when every row fits, and keeps the raw time when it cannot be read", () => {
    const table = toTableDto(parsed("timestamp,a\nUTC,W\n2026-01-01 00:00,1\ntotal,2"), {
      detail: "full",
      maxRows: 10,
      precision: "none"
    });
    expect(table).toMatchObject({ truncated: false, rowsReturned: 2 });
    expect(table.rows[1]).toEqual({ ts: "total", values: [2] });
  });
});

/** The DTO of a download result, checking that CSV and emailed results carry no files. */
const plain = (result: ReturnType<typeof toDownloadResult>) => {
  const split = splitAttachments(result);
  expect(split.attachments).toEqual([]);
  return split.value as DownloadDto;
};

describe("toDownloadResult", () => {
  it("parses a demo-live CSV into a table", () => {
    const dto = plain(
      toDownloadResult(
        { kind: "file", contentType: "text/csv", bytes: encode(csvFixture("download-kwh-csv")) },
        CONTEXT
      )
    );
    expect(DownloadDto.parse(dto)).toEqual(dto);
    expect(dto).toMatchObject({
      idSite: 219742,
      type: "kwh",
      format: "csv",
      status: "ready",
      message: null,
      file: null,
      range: RANGE
    });
    expect(dto.table?.columns).toHaveLength(11);
  });

  it("parses a CSV that starts with a byte order mark", () => {
    const dto = plain(
      toDownloadResult(
        { kind: "file", contentType: "text/csv", bytes: encode(`\uFEFF${csvFixture("download-kwh-csv-sparse")}`) },
        CONTEXT
      )
    );
    expect(dto.table?.columns[0]?.name).toBe("Solar Yield (delta)");
    expect(dto.table?.totalRows).toBe(1);
  });

  it("returns spreadsheets as an attachment the DTO describes by name, size and uri", () => {
    const bytes = Uint8Array.from(atob(loadFixture("reports", "download-xlsx").body as string), (char) =>
      char.charCodeAt(0)
    );
    const { value, attachments } = splitAttachments(
      toDownloadResult({ kind: "file", contentType: MIME_TYPES.xlsx, bytes }, { ...CONTEXT, format: "xlsx" })
    );
    const dto = value as DownloadDto;
    expect(DownloadDto.parse(dto)).toEqual(dto);
    expect(dto).toMatchObject({ status: "ready", message: null, table: null });
    expect(dto.file).toEqual({
      fileName: "vrm-219742-kwh-2026-12-04-2026-12-07.xlsx",
      mimeType: MIME_TYPES.xlsx,
      sizeBytes: bytes.byteLength,
      uri: "vrm-report://219742/vrm-219742-kwh-2026-12-04-2026-12-07.xlsx"
    });
    expect(attachments).toEqual([{ uri: dto.file?.uri, mimeType: MIME_TYPES.xlsx, bytes }]);
    expect(JSON.stringify(dto)).not.toContain(loadFixture("reports", "download-xlsx").body as string);
    const xls = splitAttachments(
      toDownloadResult({ kind: "file", contentType: "x", bytes }, { ...CONTEXT, format: "xls" })
    );
    expect((xls.value as DownloadDto).file?.mimeType).toBe(MIME_TYPES.xls);
    expect(xls.attachments[0]?.uri).toBe("vrm-report://219742/vrm-219742-kwh-2026-12-04-2026-12-07.xls");
  });

  it("builds report uris from the site id and file name only", () => {
    expect(reportUri(7, "a.xlsx")).toBe("vrm-report://7/a.xlsx");
  });

  it("explains an emailed report and never suggests retrying", () => {
    const dto = plain(toDownloadResult({ kind: "emailed", message: "Your report is being generated." }, CONTEXT));
    expect(dto).toEqual({
      idSite: 219742,
      type: "kwh",
      format: "csv",
      range: RANGE,
      status: "emailed",
      message: `Your report is being generated. ${EMAILED_NOTE}`,
      file: null,
      table: null
    });
    expect(dto.message).not.toMatch(/retry|try again/i);
  });

  it("turns an unreadable CSV into invalid_response", () => {
    let error: unknown;
    try {
      toDownloadResult({ kind: "file", contentType: "text/csv", bytes: encode('timestamp,"open') }, CONTEXT);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({
      code: "invalid_response",
      route: "reports.download",
      why: "the CSV report could not be read: a quoted field opened on line 1 is never closed"
    });
  });
});

describe("toProductionReportDto", () => {
  it("maps the demo-live report to kWh fields, hours and an ISO last-seen time", () => {
    const raw = ProductionReportResponse.parse(loadFixture("reports", "production-report").body);
    const dto = toProductionReportDto(raw, RANGE);
    expect(ProductionReportDto.parse(dto)).toEqual(dto);
    expect(dto.sites).toEqual([
      {
        idSite: 151734,
        name: "35ft Yacht",
        solarYieldKwh: 0,
        gridYieldKwh: 0.018,
        generatorYieldKwh: 0,
        totalYieldKwh: 0.018,
        solarConsumptionKwh: 0,
        gridConsumptionKwh: 0.018,
        generatorConsumptionKwh: 0,
        batteryConsumptionKwh: 0,
        totalConsumptionKwh: 0.018,
        batteryChargeKwh: 0,
        batteryDischargeKwh: 0,
        gensetRunHours: 0,
        gensetRunHoursEstimated: true,
        runHours: 0,
        lastSeen: localIsoIn("Africa/Casablanca", 1796664292000),
        firmwareVersion: "v3.86"
      }
    ]);
  });

  it("maps missing or zero fields to null", () => {
    const dto = toProductionReportDto({ status: true, data: [{ siteId: 1, lastSeen: 0 }] }, RANGE);
    expect(dto.sites[0]).toMatchObject({
      idSite: 1,
      name: null,
      solarYieldKwh: null,
      gensetRunHoursEstimated: null,
      lastSeen: null,
      firmwareVersion: null
    });
    expect(
      toProductionReportDto({ status: true, data: [{ siteId: 1, lastSeen: -5 }] }, RANGE).sites[0]?.lastSeen
    ).toBeNull();
    // 1 s after the epoch is no plausible VRM time (ADR-006): null, not 1970.
    expect(
      toProductionReportDto({ status: true, data: [{ siteId: 1, lastSeen: 1 }] }, RANGE).sites[0]?.lastSeen
    ).toBeNull();
  });
});

const POLICY = { precision: "none", exposePii: false } as const;

describe("alarms report", () => {
  it("keeps scalars, caps text and nested values, and limits the field count", () => {
    const record: Record<string, unknown> = {
      siteId: 1,
      active: true,
      cleared: null,
      missing: undefined,
      bad: Number.POSITIVE_INFINITY,
      text: "x".repeat(ALARM_TEXT_LIMIT + 10),
      nested: { a: [1, 2] }
    };
    expect(toAlarmRow(record, POLICY)).toEqual({
      siteId: 1,
      active: true,
      cleared: null,
      missing: null,
      bad: null,
      text: "x".repeat(ALARM_TEXT_LIMIT),
      nested: '{"a":[1,2]}'
    });
    const wide = Object.fromEntries(Array.from({ length: ALARM_FIELD_LIMIT + 5 }, (_, index) => [`f${index}`, index]));
    expect(Object.keys(toAlarmRow(wide, POLICY))).toHaveLength(ALARM_FIELD_LIMIT);
  });

  it("reports paging and hasMore when the page is full", () => {
    const rows = [{ siteId: 1 }, { siteId: 2 }];
    const full = toAlarmsReportDto({ status: true, data: rows }, { range: RANGE, page: 3, pageSize: 2, ...POLICY });
    expect(AlarmsReportDto.parse(full)).toEqual(full);
    expect(full).toMatchObject({ page: 3, pageSize: 2, count: 2, hasMore: true, alarms: rows });
    expect(
      toAlarmsReportDto({ status: true, data: rows }, { range: RANGE, page: 1, pageSize: 3, ...POLICY }).hasMore
    ).toBe(false);
    expect(
      toAlarmsReportDto({ status: true, data: [] }, { range: RANGE, page: 1, pageSize: 50, ...POLICY })
    ).toMatchObject({
      count: 0,
      hasMore: false,
      alarms: []
    });
  });
});

// Release review 2, WS1 C1: a type=log CSV carries GPS columns like any other logged value.
describe("download report location columns (WS1 C1)", () => {
  const GPS_LOG = [
    "timestamp,GPS [1],GPS [1],GPS [1],GPS [1],Battery Monitor [288]",
    "UTC,Latitude,Longitude,Speed,Altitude,Voltage",
    ",,,m/s,m,V",
    "2026-12-07 10:00:00,47.123456,8.654321,0.5,412,12.5",
    "2026-12-07 10:15:00,47.143333,8.674444,0.7,413,12.6",
    "2026-12-07 10:30:00,n/a,,0.2,414,12.7"
  ].join("\n");
  const FULL = { detail: "full", columns: undefined, maxRows: 10 } as const;
  const gps = parsed(GPS_LOG);
  const names = (table: ReturnType<typeof toTableDto>) => table.columns.map((column) => column.name);

  it("classifies columns by name, unit and device group", () => {
    const action = (name: string, unit: string | null, group: string | null, precision: "none" | "city" | "exact") =>
      columnAction({ index: 0, name, unit, group }, precision);
    expect(action("Latitude", null, "GPS [1]", "city")).toBe("round");
    expect(action("Position", "LNG", null, "city")).toBe("round");
    expect(action("Speed", "m/s", "GPS [1]", "city")).toBe("drop");
    expect(action("Satellites", null, "GPS [1]", "city")).toBe("drop");
    expect(action("Latitude", null, "GPS [1]", "none")).toBe("drop");
    expect(action("Latitude", null, "GPS [1]", "exact")).toBe("show");
    expect(action("Voltage", "V", "Battery Monitor [288]", "none")).toBe("show");
    expect(action("Voltage", "V", null, "none")).toBe("show");
  });

  it("drops every GPS column at none and says how many", () => {
    const table = toTableDto(gps, { ...FULL, precision: "none" });
    expect(names(table)).toEqual(["Voltage"]);
    expect(table.rows.map((row) => row.values)).toEqual([[12.5], [12.6], [12.7]]);
    expect(table.summary).toEqual([{ index: 0, count: 3, min: 12.5, max: 12.7, mean: 12.6, last: 12.7 }]);
    expect(JSON.stringify(table)).not.toMatch(/47\.|8\.6|412|0\.5/);
    expect(withheldColumns(gps, { columns: undefined, precision: "none" })).toBe(4);
    // A column filter that asks for GPS gets nothing back, and the count covers only the selection.
    expect(toTableDto(gps, { ...FULL, columns: ["gps"], precision: "none" }).columns).toEqual([]);
    expect(withheldColumns(gps, { columns: ["voltage"], precision: "none" })).toBe(0);
  });

  it("rounds latitude and longitude at city, in rows and in every statistic, and drops speed and altitude", () => {
    const table = toTableDto(gps, { ...FULL, precision: "city" });
    expect(names(table)).toEqual(["Latitude", "Longitude", "Voltage"]);
    expect(table.rows.map((row) => row.values)).toEqual([
      [47.12, 8.65, 12.5],
      [47.14, 8.67, 12.6],
      // Text in a coordinate column is withheld, not passed through.
      [null, null, 12.7]
    ]);
    expect(table.summary[0]).toEqual({ index: 0, count: 2, min: 47.12, max: 47.14, mean: 47.13, last: 47.14 });
    expect(table.summary[1]).toEqual({ index: 1, count: 2, min: 8.65, max: 8.67, mean: 8.66, last: 8.67 });
    expect(withheldColumns(gps, { columns: undefined, precision: "city" })).toBe(2);
  });

  it("passes every column through at exact", () => {
    const table = toTableDto(gps, { ...FULL, precision: "exact" });
    expect(names(table)).toEqual(["Latitude", "Longitude", "Speed", "Altitude", "Voltage"]);
    expect(table.rows[0]?.values).toEqual([47.123456, 8.654321, 0.5, 412, 12.5]);
    expect(table.summary[0]?.mean).toBe(47.133);
    expect(table.rows[2]?.values[0]).toBe("n/a");
    expect(withheldColumns(gps, { columns: undefined, precision: "exact" })).toBe(0);
  });

  it("says what it withheld in the message", () => {
    expect(locationNote(0, "none")).toBeNull();
    expect(locationNote(2, "city")).toBe(
      "2 location column(s) withheld: VRM_LOCATION_PRECISION is city. Latitude and longitude are shown rounded at city, as sent at exact."
    );
    const result = plain(
      toDownloadResult({ kind: "file", contentType: "text/csv", bytes: encode(GPS_LOG) }, { ...CONTEXT, type: "log" })
    );
    expect(result.message).toMatch(/^4 location column\(s\) withheld: VRM_LOCATION_PRECISION is none\./);
    expect(JSON.stringify(result)).not.toMatch(/47\.|8\.6/);
  });

  it("refuses a log spreadsheet below exact, and nothing else", () => {
    for (const format of ["xlsx", "xls"] as const) {
      for (const precision of ["none", "city"] as const) {
        expect(() => {
          assertLogFormat("log", format, precision);
        }).toThrow(
          expect.objectContaining({
            code: "bad_request",
            what: "Invalid vrm_download_report arguments",
            why: `a type=log ${format} file can hold GPS columns this server cannot filter; VRM_LOCATION_PRECISION is ${precision}`,
            hint: expect.stringMatching(/^Use format=csv/)
          })
        );
      }
      expect(() => {
        assertLogFormat("log", format, "exact");
      }).not.toThrow();
      expect(() => {
        assertLogFormat("kwh", format, "none");
      }).not.toThrow();
    }
    expect(() => {
      assertLogFormat("log", "csv", "none");
    }).not.toThrow();
  });
});

// Release review 2, WS1 C2: alarm rows have open fields, so they are judged by their names.
describe("alarms report row privacy (WS1 C2)", () => {
  const ROW = {
    siteId: 151734,
    siteName: "Harbour Boat",
    deviceName: "Main Battery",
    name: "Low battery",
    acknowledgedBy: "Jane van Doe",
    acknowledgedAt: "2026-12-07 10:00",
    user_email: "jane@example.com",
    userName: "Jane van Doe",
    description: "Acknowledged by jane@example.com and bob@example.org",
    latitude: 47.123456,
    lon: 8.654321,
    gpsFix: "47.12,8.65",
    siteLocation: { city: "Basel" },
    details: { note: "ok", position: [47.1, 8.6], who: { lat: 47.1 } }
  };

  it("splits field names into words", () => {
    expect(keyWords("acknowledgedBy")).toEqual(["acknowledged", "by"]);
    expect(keyWords("user_email")).toEqual(["user", "email"]);
    expect(keyWords("GPS-Fix2")).toEqual(["gps", "fix2"]);
    expect(keyWords("site1Lat")).toEqual(["site1", "lat"]);
  });

  it("classifies location and person fields", () => {
    for (const key of ["latitude", "lon", "lng", "lt", "gpsFix", "position", "siteLocation", "geo_hash", "altitude"]) {
      expect(isLocationKey(key), key).toBe(true);
    }
    for (const key of ["siteId", "deviceName", "latest", "description", "name"]) {
      expect(isLocationKey(key), key).toBe(false);
    }
    expect(personKind("acknowledgedBy")).toBe("person");
    expect(personKind("cleared_by")).toBe("person");
    expect(personKind("user")).toBe("person");
    expect(personKind("firstName")).toBe("person");
    expect(personKind("userEmail")).toBe("email");
    expect(personKind("mail")).toBe("email");
    for (const key of ["name", "siteName", "deviceName", "standby", "acknowledgedAt", "bypass"]) {
      expect(personKind(key), key).toBeNull();
    }
  });

  it("below exact drops location fields at any depth and masks people, keeping site and device names", () => {
    expect(toAlarmRow(ROW, { precision: "none", exposePii: false })).toEqual({
      siteId: 151734,
      siteName: "Harbour Boat",
      deviceName: "Main Battery",
      name: "Low battery",
      acknowledgedBy: "J*** v*** D***",
      acknowledgedAt: "2026-12-07 10:00",
      user_email: "j***@example.com",
      userName: "J*** v*** D***",
      description: "Acknowledged by j***@example.com and b***@example.org",
      details: '{"note":"ok","who":{}}'
    });
    expect(toAlarmRow(ROW, { precision: "city", exposePii: false })).not.toHaveProperty("latitude");
  });

  it("keeps location at exact and people with VRM_EXPOSE_PII=1", () => {
    const row = toAlarmRow(ROW, { precision: "exact", exposePii: true });
    expect(row).toMatchObject({
      acknowledgedBy: "Jane van Doe",
      user_email: "jane@example.com",
      description: ROW.description,
      latitude: 47.123456,
      lon: 8.654321,
      gpsFix: "47.12,8.65",
      siteLocation: '{"city":"Basel"}',
      details: JSON.stringify(ROW.details)
    });
  });

  // Security review of the RR2 fixes: masking looked only at the top-level key, so person data in a
  // nested object was stringified intact.
  it("masks people inside nested values, by the nested field's own name or its parent's", () => {
    const row = toAlarmRow(
      {
        ack: { email: "x@y.z", name: "Jane Doe", when: "10:00" },
        clearedBy: [{ id: 7, label: "Bob Ray" }],
        device: { name: "Main Battery", owner: "Ann Lee" },
        notes: ["call jane@example.com", { contact: { phone: "+33 1" } }]
      },
      POLICY
    );
    expect(row).toEqual({
      ack: '{"email":"x***@y.z","name":"J*** D***","when":"10:00"}',
      clearedBy: '[{"id":7,"label":"B*** R***"}]',
      device: '{"name":"Main Battery","owner":"A*** L***"}',
      notes: '["call j***@example.com",{"contact":{"phone":"+*** 1***"}}]'
    });
  });

  // Security review of the RR2 fixes: keys were not masked, so a map keyed by person leaked.
  it("masks emails used as keys, and keys that are not field names", () => {
    const row = toAlarmRow(
      { acks: { "jane@x.com": "acknowledged" }, acknowledgedBy: { "Jane Doe": true }, list: ['{"bob@y.org":1}'] },
      POLICY
    );
    expect(row).toEqual({
      acks: '{"j***@x.com":"acknowledged"}',
      acknowledgedBy: '{"J*** D***":true}',
      list: '["{\\"b***@y.org\\":1}"]'
    });
    expect(toAlarmRow({ acks: { "jane@x.com": "acknowledged" } }, { ...POLICY, exposePii: true })).toEqual({
      acks: '{"jane@x.com":"acknowledged"}'
    });
  });

  const EMAIL = "zelda.secret@example.com";
  const PERSON = "Zelda Quixote";
  const NEUTRAL_KEY = fc.constantFrom("info", "data", "meta", "items", "status", "x1");
  /** A row with person and location fields injected at a random depth, inside objects and arrays. */
  const nestedRow = fc
    .record({
      path: fc.array(fc.tuple(NEUTRAL_KEY, fc.boolean()), { maxLength: 5 }),
      personKey: fc.constantFrom("acknowledgedBy", "user", "firstName", "contact", "owner"),
      emailKey: fc.constantFrom("email", "userEmail", "mail"),
      locationKey: fc.constantFrom("latitude", "lon", "gpsFix", "position", "siteLocation", "geo"),
      noise: fc.dictionary(NEUTRAL_KEY, fc.oneof(fc.integer(), fc.boolean(), fc.constant("plain")), { maxKeys: 3 })
    })
    .map(({ path, personKey, emailKey, locationKey, noise }) => {
      let node: unknown = {
        ...noise,
        [personKey]: PERSON,
        [emailKey]: EMAIL,
        [locationKey]: 47.123456,
        text: `mail ${EMAIL} now`
      };
      // Person data as keys too: an email-keyed map, and a name keyed under a person field.
      node = { ...(node as object), byEmail: { [EMAIL]: "acknowledged" }, who: { [personKey]: { [PERSON]: 1 } } };
      for (const [key, inArray] of path.toReversed()) node = { [key]: inArray ? [node] : node };
      return node as Record<string, unknown>;
    });

  propTest.prop([nestedRow, fc.constantFrom("none", "city", "exact"), fc.boolean()])(
    "no unmasked person or coordinate survives at any depth unless the operator allows it",
    (record, precision, exposePii) => {
      const text = JSON.stringify(toAlarmRow(record, { precision, exposePii }));
      const people = [/zelda\.secret@/i, /Zelda/, /Quixote/];
      for (const pattern of people) expect(pattern.test(text), String(pattern)).toBe(exposePii);
      expect(text.includes("47.123456")).toBe(precision === "exact");
    }
  );

  it("masks before capping, so a cut never leaves part of an address", () => {
    const long = `${"x".repeat(ALARM_TEXT_LIMIT - 5)} jane@example.com`;
    const row = toAlarmRow({ text: long }, POLICY);
    expect(row.text).toBe(`${"x".repeat(ALARM_TEXT_LIMIT - 5)} j***`);
  });
});

// Review pass 2 (RR2 verify, probe A1): location keys got through at precision none (N1), and
// person objects had their field names masked while some person fields were not recognised (N2).
describe("alarms report row privacy, review pass 2 (N1, N2)", () => {
  const NONE = { precision: "none", exposePii: false } as const;
  const OPEN = { precision: "exact", exposePii: true } as const;

  // Each false-positive decision, with why: true means the field is dropped below exact.
  const LOCATION_TABLE: readonly (readonly [string, boolean, string])[] = [
    ["GPSLatitude", true, "camelCase acronym"],
    ["lat1", true, "digit suffix"],
    ["lon1", true, "digit suffix"],
    ["latlng", true, "compound"],
    ["LATITUDE", true, "upper case"],
    ["gpsLat", true, "gps"],
    ["coords", true, "coord"],
    ["homeAddress", true, "address"],
    ["ipAddress", true, "an IP address geolocates; fail closed"],
    ["geofence", true, "a geofence is a centre and a radius; fail closed"],
    ["geo_hash", true, "geo"],
    ["relocation", true, "location"],
    ["longName", true, "long is the longitude abbreviation; fail closed"],
    ["siteAltitude", true, "altitude word, via locationAttributeKind"],
    ["lt", true, "VRM attribute code"],
    ["isolationLat", true, "a safe word does not hide a part next to it"],
    ["relay", false, "no part"],
    ["positiveValue", false, "posit-ive is not position"],
    ["translation", false, "translat"],
    ["isolation", false, "isolat"],
    ["insulationResistance", false, "insulat"],
    ["ventilation", false, "ventilat"],
    ["relatedAlarm", false, "relat"],
    ["escalated", false, "escalat"],
    ["regulator", false, "regulat"],
    ["calculated", false, "calculat"],
    ["accumulated", false, "accumulat"],
    ["simulated", false, "simulat"],
    ["emulated", false, "emulat"],
    ["populated", false, "populat"],
    ["violation", false, "violat"],
    ["modulation", false, "modulat"],
    ["oscillation", false, "oscillat"],
    ["latest", false, "latest"],
    ["lateralLater", false, "later"],
    ["latency", false, "latenc"],
    ["latched", false, "latch"],
    ["template", false, "plat"],
    ["flatRate", false, "flat"],
    ["longest", false, "longest"],
    ["along", false, "along"],
    ["belongsTo", false, "belong"],
    ["prolonged", false, "prolong"],
    ["allocation", false, "allocation"],
    ["composition", false, "composition"],
    ["disposition", false, "disposition"]
  ];

  it.each(LOCATION_TABLE)("isLocationKey(%s) is %s (%s)", (key, location) => {
    expect(isLocationKey(key)).toBe(location);
  });

  const PERSON_TABLE: readonly (readonly [string, "email" | "person" | null, string])[] = [
    ["clearedByName", "person", "by, name"],
    ["acknowledgedByName", "person", "acknowledg"],
    ["ackName", "person", "name"],
    ["CLEAREDBY", "person", "by in any casing"],
    ["technician", "person", "technician"],
    ["installer", "person", "installer"],
    ["person", "person", "person"],
    ["assignedPerson", "person", "person"],
    ["assignee", "person", "assignee"],
    ["recipient", "person", "recipient"],
    ["operator", "person", "operator"],
    ["author", "person", "author"],
    ["contactPhone", "person", "contact"],
    ["owner", "person", "owner"],
    ["userId", "person", "user; numbers under it still stay"],
    ["EMAIL", "email", "mail in any casing"],
    ["userEmail", "email", "mail before person"],
    ["name", null, "the alarm's name; nested, its parent decides"],
    ["siteName", null, "a thing's name"],
    ["device_name", null, "a thing's name"],
    ["sitename", null, "a thing's name, one word"],
    ["acknowledgedAt", null, "a time about a person"],
    ["ownerCount", null, "a count"],
    ["standby", null, "standby"],
    ["bypass", null, "bypass"],
    ["bytesSent", null, "byte"],
    ["nearby", null, "nearby"],
    ["authorized", null, "authoriz"],
    ["contactorState", null, "contactor, an electrical relay"],
    ["__", null, "no words"]
  ];

  it.each(PERSON_TABLE)("personKind(%s) is %s (%s)", (key, kind) => {
    expect(personKind(key)).toBe(kind);
  });

  it("masks every key under a person or email field, even one shaped like a field name", () => {
    const row = toAlarmRow(
      { acknowledgedBy: { jsmith: "ok", jbyron: 1 }, notifyEmail: { "jane@x.com": 1, opsdesk: 2 } },
      NONE
    );
    expect(row.acknowledgedBy).toBe(JSON.stringify({ [maskName("jsmith")]: maskName("ok"), [maskName("jbyron")]: 1 }));
    expect(String(row.acknowledgedBy)).not.toContain("jsmith");
    expect(String(row.notifyEmail)).not.toContain("jane@");
    expect(String(row.notifyEmail)).not.toContain("opsdesk");
  });

  it("keeps keys under a person field when PII is exposed", () => {
    const row = toAlarmRow({ acknowledgedBy: { jsmith: "ok" } }, OPEN);
    expect(row.acknowledgedBy).toBe(JSON.stringify({ jsmith: "ok" }));
  });

  it("regression: the verifier's probe row", () => {
    const row = {
      siteId: 1,
      name: "Low battery",
      GPSLatitude: 51.501234,
      GPSLongitude: -0.141234,
      lat1: 51.501234,
      lon1: -0.141234,
      gpsLat: 51.5,
      LATITUDE: 51.5,
      latlng: "51.501234,-0.141234",
      clearedByName: "Jane Doe",
      acknowledgedByName: "Jane Doe",
      ackName: "Jane Doe",
      technician: "Jane Doe",
      installer: "Jane Doe",
      operator: "Jane Doe",
      author: "Jane Doe",
      attributes: [
        { code: "lt", value: 51.501234 },
        { code: "lg", value: -0.141234 },
        { code: "V", value: 12.5 }
      ],
      "jane@example.com": "acknowledged",
      meta: { "john@example.com": "x", acks: { "Jane Doe": 1 } },
      user: { id: 5, name: "Jane Doe", firstName: "Jane", active: true },
      device: { name: "BMV-712" },
      description: "Geofence left at 51.501234,-0.141234 by jane@example.com"
    };
    expect(toAlarmRow(row, NONE)).toEqual({
      siteId: 1,
      name: "Low battery",
      clearedByName: "J*** D***",
      acknowledgedByName: "J*** D***",
      ackName: "J*** D***",
      technician: "J*** D***",
      installer: "J*** D***",
      operator: "J*** D***",
      author: "J*** D***",
      attributes: '[{"code":"V","value":12.5}]',
      "j***@example.com": "acknowledged",
      meta: '{"j***@example.com":"x","acks":{"J*** D***":1}}',
      user: '{"id":5,"name":"J*** D***","firstName":"J***","active":true}',
      device: '{"name":"BMV-712"}',
      description: `Geofence left at ${COORDINATES_WITHHELD} by j***@example.com`
    });
    expect(toAlarmRow(row, OPEN)).toEqual({
      ...row,
      attributes: JSON.stringify(row.attributes),
      meta: JSON.stringify(row.meta),
      user: JSON.stringify(row.user),
      device: '{"name":"BMV-712"}'
    });
  });

  it("drops objects coded as location attributes at any depth, and reduces a row coded as one to its code", () => {
    expect(hasLocationCode({ attributeCode: "LAT", value: 1 })).toBe(true);
    expect(hasLocationCode({ attribute_code: "lng" })).toBe(true);
    expect(hasLocationCode({ code: 51 })).toBe(false);
    expect(hasLocationCode({ kode: "lt" })).toBe(false);
    expect(hasLocationCode({ code: "V" })).toBe(false);
    const nested = { a: { b: { pos: { Code: "lt", value: 51.5 }, keep: { code: "V", value: 1 } } } };
    expect(toAlarmRow(nested, NONE)).toEqual({ a: '{"b":{"keep":{"code":"V","value":1}}}' });
    expect(toAlarmRow(nested, { precision: "city", exposePii: false })).toEqual({
      a: '{"b":{"keep":{"code":"V","value":1}}}'
    });
    expect(toAlarmRow(nested, { precision: "exact", exposePii: false }).a).toContain("51.5");
    expect(toAlarmRow({ siteId: 1, attributeCode: "lt", value: 51.5 }, NONE)).toEqual({ attributeCode: "lt" });
    expect(
      toAlarmRow({ siteId: 1, attributeCode: "lt", value: 51.5 }, { precision: "exact", exposePii: false })
    ).toEqual({
      siteId: 1,
      attributeCode: "lt",
      value: 51.5
    });
  });

  it("masks person values, never field names, and keeps numbers and booleans under person keys", () => {
    expect(toAlarmRow({ user: { id: 5, name: "Jane Doe", admin: false, mail: "jane@x.com" } }, NONE)).toEqual({
      user: '{"id":5,"name":"J*** D***","admin":false,"mail":"j***@x.com"}'
    });
    expect(toAlarmRow({ owner: "jane@x.com", technician: "Jane Doe <jane@x.com>", userId: 7 }, NONE)).toEqual({
      owner: "j***@x.com",
      technician: "J*** D*** <***",
      userId: 7
    });
    expect(toAlarmRow({ "Jane Doe": 1, "51.501234,-0.141234": 2, ok_key: 3 }, NONE)).toEqual({
      "J*** D***": 1,
      [COORDINATES_WITHHELD]: 2,
      ok_key: 3
    });
    expect(toAlarmRow({ "51.501234,-0.141234": 2 }, { precision: "none", exposePii: true })).toEqual({
      [COORDINATES_WITHHELD]: 2
    });
    expect(toAlarmRow({ "Jane Doe": 1 }, { precision: "none", exposePii: true })).toEqual({ "Jane Doe": 1 });
  });

  it("withholds coordinate pairs in free text below exact only", () => {
    const text = "at 51.501234, -0.141234 and 47.123;8.654 not 12.5 V";
    expect(toAlarmRow({ text }, { precision: "city", exposePii: true }).text).toBe(
      `at ${COORDINATES_WITHHELD} and ${COORDINATES_WITHHELD} not 12.5 V`
    );
    expect(toAlarmRow({ text }, { precision: "exact", exposePii: false }).text).toBe(text);
    expect(toAlarmRow({ nested: [text] }, { precision: "none", exposePii: true }).nested).toBe(
      JSON.stringify([`at ${COORDINATES_WITHHELD} and ${COORDINATES_WITHHELD} not 12.5 V`])
    );
  });

  const EMAIL = "zora.hidden@example.org";
  const FULL_NAME = "Zora Pemberton";
  const COORD = 51.987654;
  const COORD_TEXT = "51.987654,-0.876543";
  /** Any casing of a key, so classification cannot depend on it. */
  const anyCase = (key: string): fc.Arbitrary<string> =>
    fc
      .array(fc.boolean(), { minLength: key.length, maxLength: key.length })
      .map((upper) =>
        Array.from(key, (char, index) => (upper[index] ? char.toUpperCase() : char.toLowerCase())).join("")
      );
  const PERSON_KEYS = [
    "clearedByName",
    "acknowledgedByName",
    "ackName",
    "acknowledged_by",
    "technician",
    "installer",
    "operator",
    "author",
    "contact",
    "owner",
    "user",
    "userName",
    "createdBy"
  ];
  const EMAIL_KEYS = ["email", "userEmail", "contact_mail"];
  const LOCATION_KEYS = [
    "GPSLatitude",
    "lat1",
    "lon2",
    "latlng",
    "gpsLat",
    "LATITUDE",
    "coords",
    "position",
    "siteLocation",
    "geo",
    "homeAddress",
    "lng"
  ];
  const NEUTRAL = fc.constantFrom("info", "data", "meta", "items", "status", "x1");
  const injected = fc
    .record({
      path: fc.array(fc.tuple(NEUTRAL, fc.boolean()), { maxLength: 4 }),
      personKey: fc.constantFrom(...PERSON_KEYS).chain(anyCase),
      emailKey: fc.constantFrom(...EMAIL_KEYS).chain(anyCase),
      locationKey: fc.constantFrom(...LOCATION_KEYS).chain(anyCase),
      codeKey: fc.constantFrom("code", "Code", "attributeCode", "ATTRIBUTE_CODE"),
      code: fc.constantFrom("lt", "lg", "LAT", "lng", "latitude"),
      noise: fc.dictionary(NEUTRAL, fc.oneof(fc.integer({ min: 0, max: 999 }), fc.boolean()), { maxKeys: 2 })
    })
    .map(({ path, personKey, emailKey, locationKey, codeKey, code, noise }) => {
      let node: unknown = {
        ...noise,
        [personKey]: FULL_NAME,
        [emailKey]: EMAIL,
        [locationKey]: COORD,
        attr: [{ [codeKey]: code, value: COORD }],
        note: `seen at ${COORD_TEXT} by ${EMAIL}`,
        people: { [FULL_NAME]: 1, [EMAIL]: 2 },
        [personKey + "s"]: { id: 3, name: FULL_NAME }
      };
      for (const [key, inArray] of path.toReversed()) node = { [key]: inArray ? [node] : node };
      return node as Record<string, unknown>;
    });

  propTest.prop([injected])(
    "at defaults no email, full name or coordinate survives anywhere, keys included",
    (record) => {
      const text = JSON.stringify(toAlarmRow(record, NONE));
      for (const secret of ["zora.hidden", "Zora", "Pemberton", "51.98", "0.876"])
        expect(text, secret).not.toContain(secret);
    }
  );

  propTest.prop([injected])("at exact with VRM_EXPOSE_PII=1 all of them survive", (record) => {
    const text = JSON.stringify(toAlarmRow(record, OPEN));
    for (const secret of [EMAIL, FULL_NAME, String(COORD), COORD_TEXT]) expect(text, secret).toContain(secret);
  });
});
