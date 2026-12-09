/**
 * reports tools through a real MCP client: contract tests on demo-live fixtures, the 202 "emailed"
 * path, the 365-day cap, spreadsheets as base64, the error matrix, the site allowlist and token
 * hygiene.
 */
import { describe, expect, it } from "vitest";
import { connectHttp } from "../../test/support/clients.js";
import type { Era } from "../../test/support/clients.js";
import { assertMatchesOutputSchema } from "../../test/support/contract.js";
import { loadFixture } from "../../test/support/fixtures.js";
import { registrationHost } from "../../test/support/host.js";
import { TEST_TOKEN, testServer } from "../../test/support/server.js";
import { EMAILED_NOTE } from "../dto/reports.js";
import { MIME_TYPES } from "../vrm/endpoints/reports.js";
import { register } from "./reports.js";
import type { TestServer } from "../../test/support/server.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/client";
import { structuredOf } from "../../test/support/tool-error.js";
import { expectedBasis, localIsoIn, wallInZone } from "../../test/support/zone.js";

const SITE = 219742;
const NOW_S = Date.UTC(2026, 11, 7, 12) / 1000;
const ME = { success: true, user: { id: 22, name: "Demo User" } };
const ENV = { VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: "reports" };
const CASABLANCA = "Africa/Casablanca";
const NOW_ISO = localIsoIn(CASABLANCA, NOW_S * 1000);
const DEC_1 = wallInZone(CASABLANCA, 2026, 12, 1);

async function call(
  name: string,
  args: Record<string, unknown>,
  script: (server: TestServer) => void,
  env: Record<string, string> = ENV,
  era: Era = "modern"
): Promise<{ server: TestServer; result: CallToolResult; tool: Tool }> {
  const server = testServer(env);
  script(server);
  const { client, close } = await connectHttp(server.factory, era);
  try {
    const { tools } = await client.listTools();
    const result = await client.callTool({ name, arguments: args });
    server.fake.assertNoTokenLeak(result);
    return { server, result, tool: tools.find((tool) => tool.name === name) as Tool };
  } finally {
    await close();
  }
}

const withZone = (server: TestServer, timezone = "Africa/Casablanca") =>
  server.fake
    .on("GET", "/users/me", { json: ME })
    .on("GET", "/users/22/installations", { json: { success: true, records: [{ idSite: SITE, timezone }] } });
const data = (result: CallToolResult) => (structuredOf(result) as { data: Record<string, unknown> }).data;
const error = (result: CallToolResult) => (structuredOf(result) as { error: Record<string, unknown> }).error;
const CSV = { "content-type": "text/csv" };

describe("vrm_download_report", () => {
  it("parses the demo-live kwh CSV into a summary table (contract test)", async () => {
    const fixture = loadFixture("reports", "download-kwh-csv");
    expect(fixture.provenance.kind).toBe("demo-live");
    const { server, result, tool } = await call("vrm_download_report", { idSite: SITE, preset: "last7d" }, (s) => {
      withZone(s).onReports("GET", "/download", { body: fixture.body as string, headers: CSV });
    });
    assertMatchesOutputSchema(tool, structuredOf(result));
    const dto = data(result);
    expect(dto).toMatchObject({ idSite: SITE, type: "kwh", format: "csv", status: "ready", message: null, file: null });
    expect(dto.range).toEqual({
      start: localIsoIn(CASABLANCA, DEC_1),
      end: NOW_ISO,
      timeZone: CASABLANCA,
      tzSource: "site",
      preset: "last7d"
    });
    const table = dto.table as Record<string, unknown> & { columns: unknown[]; summary: { count: number }[] };
    expect(table).toMatchObject({
      timeZone: CASABLANCA,
      timeBasis: expectedBasis(CASABLANCA, 0, Date.UTC(2026, 11, 4, 17, 45)),
      totalRows: 16,
      rowsReturned: 0,
      truncated: false,
      raggedRows: 0,
      rows: []
    });
    expect(table.columns).toHaveLength(11);
    expect(table.columns[6]).toEqual({ index: 6, group: null, name: "Battery to consumers", unit: "kWh" });
    // Summary only (detail defaults to summary): per-column counts, with stats for the filled ones.
    expect(table.summary.map((column) => column.count)).toEqual([0, 0, 0, 0, 0, 2, 16, 0, 0, 0, 0]);
    expect(table.summary[6]).toEqual({ index: 6, count: 16, min: 0.03, max: 0.13, mean: 0.076, last: 0.04 });
    const request = server.fake.requestsTo("/download")[0];
    expect(request?.host).toBe("reports");
    expect(request?.query.toString()).toBe(
      `idSite=${SITE}&startTime=${DEC_1 / 1000}&endTime=${NOW_S}&type=kwh&format=csv`
    );
  });

  it("resolves a preset at local midnight in the site's zone", async () => {
    // Amsterdam is UTC+1 in December under every tzdata release, so a UTC fallback could not pass.
    const { server } = await call("vrm_download_report", { idSite: SITE, preset: "last7d" }, (s) => {
      withZone(s, "Europe/Amsterdam").onReports("GET", "/download", {
        body: loadFixture("reports", "download-kwh-csv").body as string,
        headers: CSV
      });
    });
    expect(server.fake.requestsTo("/download")[0]?.query.get("startTime")).toBe(
      String(Date.UTC(2026, 10, 30, 23) / 1000)
    );
  });

  it("returns rows with detail=full, filtered columns and maxRows", async () => {
    const { result } = await call(
      "vrm_download_report",
      { idSite: SITE, type: "log", start: NOW_S - 3 * 3600, detail: "full", columns: ["Battery Monitor"], maxRows: 3 },
      (s) => {
        withZone(s).onReports("GET", "/download", {
          body: loadFixture("reports", "download-log-csv").body as string,
          headers: CSV
        });
      }
    );
    const table = data(result).table as { rows: unknown[]; truncated: boolean; columns: { group: string }[] };
    expect(table.rows).toHaveLength(3);
    expect(table.truncated).toBe(true);
    expect(new Set(table.columns.map((column) => column.group))).toEqual(new Set(["Battery Monitor [288]"]));
  });

  it.each(["modern", "legacy"] as const)(
    "sends an xlsx file to a %s client as an embedded resource the DTO describes, and marks the tool not idempotent",
    async (era) => {
      const fixture = loadFixture("reports", "download-xlsx");
      const bytes = Uint8Array.from(atob(fixture.body as string), (char) => char.charCodeAt(0));
      const { result, tool } = await call(
        "vrm_download_report",
        { idSite: SITE, format: "xlsx", preset: "yesterday" },
        (s) => {
          withZone(s).onReports("GET", "/download", { body: bytes, headers: { "content-type": MIME_TYPES.xlsx } });
        },
        ENV,
        era
      );
      assertMatchesOutputSchema(tool, structuredOf(result));
      const uri = "vrm-report://219742/vrm-219742-kwh-2026-12-06-2026-12-07.xlsx";
      expect(data(result).file).toEqual({
        fileName: "vrm-219742-kwh-2026-12-06-2026-12-07.xlsx",
        mimeType: MIME_TYPES.xlsx,
        sizeBytes: bytes.byteLength,
        uri
      });
      // The bytes travel only in the resource block, untouched by the text sanitiser.
      expect(result.content[1]).toEqual({
        type: "resource",
        resource: { uri, mimeType: MIME_TYPES.xlsx, blob: fixture.body }
      });
      expect(JSON.stringify(structuredOf(result))).not.toContain((fixture.body as string).slice(0, 200));
      expect(tool.annotations).toEqual({
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true
      });
    }
  );

  it("says the report will be emailed on HTTP 202 and does not suggest a retry (demo-live)", async () => {
    const fixture = loadFixture("reports", "download-202");
    const { result, tool } = await call("vrm_download_report", { idSite: SITE }, (s) => {
      withZone(s).onReports("GET", "/download", { status: 202, json: fixture.body });
    });
    assertMatchesOutputSchema(tool, structuredOf(result));
    expect(result.isError).toBeUndefined();
    expect(data(result)).toMatchObject({
      idSite: SITE,
      status: "emailed",
      message: `Your report is being generated. You will receive an email when it is ready. ${EMAILED_NOTE}`,
      file: null,
      table: null
    });
    expect(JSON.stringify(result)).not.toMatch(/retry|try again/i);
  });

  it("rejects millisecond times before any request (they made VRM email a report live)", async () => {
    const { server, result } = await call(
      "vrm_download_report",
      { idSite: SITE, start: NOW_S * 1000 },
      () => undefined
    );
    expect(error(result)).toMatchObject({
      code: "bad_request",
      message: "start looks like milliseconds",
      retryable: false
    });
    expect(server.fake.requests).toHaveLength(0);
  });

  // Release review 2, WS1 C1: a log spreadsheet would pass GPS columns through unfiltered.
  it("refuses a type=log spreadsheet below exact precision before any request", async () => {
    for (const precision of ["none", "city"]) {
      const { server, result } = await call(
        "vrm_download_report",
        { idSite: SITE, type: "log", format: "xlsx" },
        () => undefined,
        { ...ENV, VRM_LOCATION_PRECISION: precision }
      );
      expect(error(result)).toMatchObject({
        code: "bad_request",
        why: `a type=log xlsx file can hold GPS columns this server cannot filter; VRM_LOCATION_PRECISION is ${precision}`,
        retryable: false
      });
      expect(server.fake.requests).toHaveLength(0);
    }
    const exact = await call(
      "vrm_download_report",
      { idSite: SITE, type: "log", format: "xlsx", start: NOW_S - 3600, end: NOW_S },
      (s) => {
        withZone(s).onReports("GET", "/download", {
          body: new Uint8Array([0x50, 0x4b, 3, 4]),
          headers: { "content-type": MIME_TYPES.xlsx }
        });
      },
      { ...ENV, VRM_LOCATION_PRECISION: "exact" }
    );
    expect(exact.result.isError).not.toBe(true);
  });

  it("enforces the 365-day cap before calling the Reports API", async () => {
    const { server, result } = await call(
      "vrm_download_report",
      { idSite: SITE, start: NOW_S - 400 * 86400 },
      withZone
    );
    expect(error(result)).toMatchObject({
      code: "bad_request",
      message: "Time range too long",
      why: "400 days requested; the VRM Reports API allows at most 365 days"
    });
    expect(server.fake.requestsTo("/download")).toHaveLength(0);
  });

  it.each([
    [401, "auth", {}, { retryable: false }],
    [403, "forbidden", {}, { retryable: false }],
    [404, "not_found", {}, { retryable: false }],
    [429, "rate_limited", { headers: { "retry-after": "30" } }, { retryable: true, retryAfterSeconds: 30 }],
    [500, "upstream_unavailable", {}, { retryable: true }]
  ])("maps HTTP %i to %s", async (status, code, extra, expected) => {
    const { result } = await call("vrm_download_report", { idSite: SITE }, (s) => {
      withZone(s).onReports("GET", "/download", { status, json: { success: false, errors: ["x"] }, ...extra });
    });
    expect(result.isError).toBe(true);
    expect(error(result)).toMatchObject({ code, httpStatus: status, ...expected });
  });

  it("reports a 200 JSON body instead of a file as api_error with VRM's message", async () => {
    const { result } = await call("vrm_download_report", { idSite: SITE }, (s) => {
      withZone(s).onReports("GET", "/download", { json: { success: false, errors: ["No data", "Try later"] } });
    });
    expect(error(result)).toMatchObject({ code: "api_error", why: "No data; Try later", retryable: false });
  });

  it("reports an unreadable CSV as invalid_response", async () => {
    const { result } = await call("vrm_download_report", { idSite: SITE }, (s) => {
      withZone(s).onReports("GET", "/download", { body: 'timestamp,"broken', headers: CSV });
    });
    expect(error(result)).toMatchObject({ code: "invalid_response", retryable: false });
  });

  it("hints at summary and csv when the output is too large", async () => {
    const bytes = new Uint8Array(40_000).fill(7);
    const { result } = await call(
      "vrm_download_report",
      { idSite: SITE, format: "xlsx" },
      (s) => {
        withZone(s).onReports("GET", "/download", { body: bytes, headers: { "content-type": MIME_TYPES.xlsx } });
      },
      { ...ENV, VRM_MAX_OUTPUT_BYTES: "20000" }
    );
    expect(error(result)).toMatchObject({ code: "output_too_large" });
    expect(String(error(result).hint)).toMatch(/^Narrow the date range/);
    expect(String(error(result).message)).toMatch(/53336 of them in 1 attached file\(s\), base64/);
  });

  it("refuses a site outside VRM_ALLOWED_SITES", async () => {
    const { server, result } = await call("vrm_download_report", { idSite: SITE }, withZone, {
      ...ENV,
      VRM_ALLOWED_SITES: "1"
    });
    expect(error(result).code).toBe("site_not_allowed");
    expect(server.fake.requestsTo("/download")).toHaveLength(0);
  });

  it("labels demo data and never returns the demo token", async () => {
    const { result } = await call(
      "vrm_download_report",
      { idSite: SITE },
      (s) => {
        s.fake.withDemoLogin();
        withZone(s).onReports("GET", "/download", {
          body: loadFixture("reports", "download-kwh-csv-sparse").body as string,
          headers: CSV
        });
      },
      { VRM_DEMO: "1", VRM_TOOLSETS: "reports" }
    );
    expect((structuredOf(result) as { meta: { demo: boolean } }).meta.demo).toBe(true);
  });
});

describe("vrm_get_production_report", () => {
  it("returns the demo-live report in kWh (contract test) and computes it in the first site's zone", async () => {
    const { server, result, tool } = await call(
      "vrm_get_production_report",
      { siteIds: [SITE], preset: "thisMonth" },
      (s) => {
        withZone(s).onReports("POST", "/production-report", { json: loadFixture("reports", "production-report").body });
      }
    );
    assertMatchesOutputSchema(tool, structuredOf(result));
    expect(data(result)).toEqual({
      range: {
        start: localIsoIn(CASABLANCA, DEC_1),
        end: NOW_ISO,
        timeZone: CASABLANCA,
        tzSource: "site",
        preset: "thisMonth"
      },
      // The demo-live fixture answers for 151734 (its kWh rounded to 3 decimals; lastSeen 1796664292).
      sites: [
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
          lastSeen: localIsoIn(CASABLANCA, 1796664292000),
          firmwareVersion: "v3.86"
        }
      ]
    });
    expect(JSON.parse(server.fake.requestsTo("/production-report")[0]?.body ?? "")).toEqual({
      start: DEC_1 / 1000,
      end: NOW_S,
      siteIds: [SITE],
      timezone: CASABLANCA,
      report_format: "json"
    });
  });

  it("computes a preset at local midnight in the first site's zone", async () => {
    const { server } = await call("vrm_get_production_report", { siteIds: [SITE], preset: "thisMonth" }, (s) => {
      withZone(s, "Europe/Amsterdam").onReports("POST", "/production-report", { json: { status: true, data: [] } });
    });
    expect(JSON.parse(server.fake.requestsTo("/production-report")[0]?.body ?? "")).toMatchObject({
      start: Date.UTC(2026, 10, 30, 23) / 1000,
      timezone: "Europe/Amsterdam"
    });
  });

  it("uses timeZone from the request, in its canonical spelling, without looking up the site", async () => {
    const { server, result } = await call(
      "vrm_get_production_report",
      { siteIds: [SITE], timeZone: "europe/PARIS", preset: "today" },
      (s) => {
        s.fake.onReports("POST", "/production-report", { json: { status: true, data: [] } });
      }
    );
    expect(data(result)).toEqual({
      range: {
        start: "2026-12-07T00:00:00+01:00",
        end: "2026-12-07T13:00:00+01:00",
        timeZone: "Europe/Paris",
        tzSource: "request",
        preset: "today"
      },
      sites: []
    });
    expect(JSON.parse(server.fake.requestsTo("/production-report")[0]?.body ?? "")).toEqual({
      start: Date.UTC(2026, 11, 6, 23) / 1000,
      end: NOW_S,
      siteIds: [SITE],
      timezone: "Europe/Paris",
      report_format: "json"
    });
    expect(server.fake.requests.map((request) => request.path)).toEqual(["/production-report"]);
  });

  it("rejects an unknown time zone and an empty site list in the input schema", async () => {
    for (const [args, detail] of [
      [{ siteIds: [SITE], timeZone: "Mars/Olympus" }, "timeZone: unknown IANA time zone"],
      [{ siteIds: [] }, "siteIds: Too small: expected array to have >=1 items"]
    ] as const) {
      const { server, result } = await call("vrm_get_production_report", args, () => undefined);
      expect(result.isError).toBe(true);
      expect(structuredOf(result)).toBeUndefined();
      expect((result.content as { text: string }[])[0]?.text).toBe(
        `Input validation error: Invalid arguments for tool vrm_get_production_report: ${detail}`
      );
      expect(server.fake.requests).toHaveLength(0);
    }
  });

  it("drops sites outside VRM_ALLOWED_SITES from the rows and refuses requests naming them", async () => {
    const all = loadFixture("reports", "production-report-all-sites").body;
    const allowed = await call(
      "vrm_get_production_report",
      { siteIds: [SITE], timeZone: "UTC" },
      (s) => {
        s.fake.onReports("POST", "/production-report", { json: all });
      },
      { ...ENV, VRM_ALLOWED_SITES: String(SITE) }
    );
    expect((data(allowed.result).sites as { idSite: number }[]).map((site) => site.idSite)).toEqual([SITE]);
    const refused = await call("vrm_get_production_report", { siteIds: [SITE, 5], timeZone: "UTC" }, () => undefined, {
      ...ENV,
      VRM_ALLOWED_SITES: String(SITE)
    });
    expect(error(refused.result).code).toBe("site_not_allowed");
    expect(refused.server.fake.requests).toHaveLength(0);
  });

  it("maps 403 to forbidden", async () => {
    const { result } = await call("vrm_get_production_report", { siteIds: [SITE], timeZone: "UTC" }, (s) => {
      s.fake.onReports("POST", "/production-report", { status: 403, json: { success: false, errors: ["no"] } });
    });
    expect(error(result)).toMatchObject({ code: "forbidden", httpStatus: 403, retryable: false });
  });
});

describe("vrm_get_alarms_report", () => {
  it("returns the demo-live empty page (contract test) with the paging sent", async () => {
    const { server, result, tool } = await call(
      "vrm_get_alarms_report",
      { siteIds: [SITE], page: 2, pageSize: 10 },
      (s) => {
        withZone(s).onReports("POST", "/alarms-report", { json: loadFixture("reports", "alarms-report-empty").body });
      }
    );
    assertMatchesOutputSchema(tool, structuredOf(result));
    expect(data(result)).toEqual({
      range: {
        start: localIsoIn(CASABLANCA, (NOW_S - 86400) * 1000),
        end: NOW_ISO,
        timeZone: CASABLANCA,
        tzSource: "site",
        preset: null
      },
      page: 2,
      pageSize: 10,
      count: 0,
      hasMore: false,
      alarms: []
    });
    expect(JSON.parse(server.fake.requestsTo("/alarms-report")[0]?.body ?? "")).toEqual({
      start: NOW_S - 86400,
      end: NOW_S,
      siteIds: [SITE],
      timezone: "Africa/Casablanca",
      pageSize: 10,
      pageNumber: 2,
      report_format: "json"
    });
  });

  it("returns rows with their fields and hasMore when the page is full", async () => {
    const rows = [
      { siteId: SITE, description: "Low battery", started: 1796000000 },
      { siteId: SITE, description: "High temperature", started: 1796000100 }
    ];
    const { result, tool } = await call(
      "vrm_get_alarms_report",
      { siteIds: [SITE], pageSize: 2, timeZone: "UTC" },
      (s) => {
        s.fake.onReports("POST", "/alarms-report", { json: { status: true, data: rows } });
      }
    );
    assertMatchesOutputSchema(tool, structuredOf(result));
    expect(data(result)).toMatchObject({ count: 2, hasMore: true, alarms: rows });
  });

  // Release review 2, WS1 C2 (probe p4): rows used to pass people and positions through raw.
  it("drops position fields and masks people in rows, unless the operator allows them", async () => {
    const row = {
      siteId: SITE,
      deviceName: "Battery Monitor",
      acknowledgedBy: "Jane van Doe",
      email: "jane@example.com",
      latitude: 47.123456,
      longitude: 8.654321
    };
    const script = (s: TestServer) => {
      s.fake.onReports("POST", "/alarms-report", { json: { status: true, data: [row] } });
    };
    const masked = await call("vrm_get_alarms_report", { siteIds: [SITE], timeZone: "UTC" }, script);
    expect(data(masked.result).alarms).toEqual([
      { siteId: SITE, deviceName: "Battery Monitor", acknowledgedBy: "J*** v*** D***", email: "j***@example.com" }
    ]);
    expect(JSON.stringify(masked.result)).not.toMatch(/Jane|jane@|47\.1|8\.6/);
    const open = await call("vrm_get_alarms_report", { siteIds: [SITE], timeZone: "UTC" }, script, {
      ...ENV,
      VRM_LOCATION_PRECISION: "exact",
      VRM_EXPOSE_PII: "1"
    });
    expect(data(open.result).alarms).toEqual([row]);
  });

  it("rejects ranges over 365 days and maps 500", async () => {
    const long = await call(
      "vrm_get_alarms_report",
      { siteIds: [SITE], timeZone: "UTC", start: NOW_S - 366 * 86400 },
      () => undefined
    );
    expect(error(long.result)).toMatchObject({
      code: "bad_request",
      why: "366 days requested; the VRM Reports API allows at most 365 days",
      retryable: false
    });
    expect(long.server.fake.requests).toHaveLength(0);
    const down = await call("vrm_get_alarms_report", { siteIds: [SITE], timeZone: "UTC" }, (s) => {
      s.fake.onReports("POST", "/alarms-report", { status: 500, json: { success: false, errors: ["boom"] } });
    });
    expect(error(down.result)).toMatchObject({ code: "upstream_unavailable", retryable: true });
  });
});

describe("reports registration", () => {
  it("registers the three Reports API tools in the reports toolset", () => {
    const host = registrationHost();
    register(host);
    expect(host.queued.map((tool) => [tool.name, tool.toolset])).toEqual([
      ["vrm_download_report", "reports"],
      ["vrm_get_production_report", "reports"],
      ["vrm_get_alarms_report", "reports"]
    ]);
  });
});
