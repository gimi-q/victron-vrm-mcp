import { beforeEach, describe, expect, it } from "vitest";
import { ManualClock } from "../../../test/support/clock.js";
import { FAKE_BASE_URLS, FakeVrm } from "../../../test/support/fake-vrm.js";
import { loadFixture } from "../../../test/support/fixtures.js";
import { VrmHttp } from "../http.js";
import {
  AlarmsReportResponse,
  DOWNLOAD_FORMATS,
  DOWNLOAD_TYPES,
  EMAILED_FALLBACK,
  MAX_REPORT_DAYS,
  MIME_TYPES,
  ProductionReportResponse,
  downloadReport,
  getAlarmsReport,
  getProductionReport
} from "./reports.js";
import type { VrmError } from "../errors.js";
import type { DownloadQuery } from "./reports.js";

let fake: FakeVrm;
let vrm: VrmHttp;

function client(allowedSites?: number[]): VrmHttp {
  return new VrmHttp({
    auth: { kind: "token", token: "tok-abcdef", tokenKind: "Token" },
    timeoutMs: 1000,
    cache: false,
    allowedSites,
    retry: { maxRetries: 0, baseMs: 1, capMs: 1, maxRetryAfterMs: 0 },
    testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS, clock: new ManualClock() }
  });
}

beforeEach(() => {
  fake = new FakeVrm();
  vrm = client();
});

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error as VrmError
  );
const QUERY: DownloadQuery = { idSite: 219742, startTime: 1796400000, endTime: 1796486400, type: "kwh", format: "csv" };
const CSV = { "content-type": "text/csv" };

describe("spec constants (Reports API openapi-spec, 2026-12-07)", () => {
  it("lists the documented download types and formats and the 365-day limit", () => {
    expect(DOWNLOAD_TYPES).toEqual(["log", "kwh"]);
    expect(DOWNLOAD_FORMATS).toEqual(["csv", "xlsx", "xls"]);
    expect(MAX_REPORT_DAYS).toBe(365);
    expect(MIME_TYPES).toEqual({
      csv: "text/csv",
      xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      xls: "application/vnd.ms-excel"
    });
  });
});

describe("downloadReport", () => {
  it("calls GET /download on the Reports host with the documented query and returns the file bytes", async () => {
    const fixture = loadFixture("reports", "download-kwh-csv");
    fake.onReports("GET", "/download", { body: fixture.body as string, headers: CSV });
    const response = await downloadReport(vrm, QUERY);
    expect(response.data.kind).toBe("file");
    const file = response.data as Extract<typeof response.data, { kind: "file" }>;
    expect(file.contentType).toBe("text/csv");
    expect(new TextDecoder().decode(file.bytes)).toBe(fixture.body);
    const [request] = fake.requests;
    expect([request?.host, request?.method, request?.path]).toEqual(["reports", "GET", "/download"]);
    expect(request?.query.toString()).toBe("idSite=219742&startTime=1796400000&endTime=1796486400&type=kwh&format=csv");
    expect(request?.headers.get("x-authorization")).toBe("Token tok-abcdef");
  });

  it("keeps binary spreadsheets byte for byte", async () => {
    const bytes = Uint8Array.from(atob(loadFixture("reports", "download-xlsx").body as string), (char) =>
      char.charCodeAt(0)
    );
    fake.onReports("GET", "/download", { body: bytes, headers: { "content-type": MIME_TYPES.xlsx } });
    const response = await downloadReport(vrm, { ...QUERY, format: "xlsx" });
    expect(response.data).toEqual({ kind: "file", contentType: MIME_TYPES.xlsx, bytes });
    expect(bytes.slice(0, 2)).toEqual(new Uint8Array([0x50, 0x4b])); // a zip container, as xlsx is
  });

  it("turns HTTP 202 into 'emailed' with VRM's message (demo-live)", async () => {
    const fixture = loadFixture("reports", "download-202");
    fake.onReports("GET", "/download", { status: 202, json: fixture.body });
    const response = await downloadReport(vrm, QUERY);
    expect(response.status).toBe(202);
    expect(response.data).toEqual({
      kind: "emailed",
      message: "Your report is being generated. You will receive an email when it is ready."
    });
  });

  it.each([
    ["no body", { status: 202 }],
    ["a body that is not JSON", { status: 202, body: "queued" }],
    ["a blank message", { status: 202, json: { message: "  " } }],
    ["no message field", { status: 202, json: { ok: true } }]
  ])("uses a fixed message for a 202 with %s", async (_why, reply) => {
    fake.onReports("GET", "/download", reply);
    expect((await downloadReport(vrm, QUERY)).data).toEqual({ kind: "emailed", message: EMAILED_FALLBACK });
  });

  it("reports a 200 JSON body as api_error with VRM's words", async () => {
    fake.onReports(
      "GET",
      "/download",
      { json: { status: false, errors: ["No data", "Try later"] } },
      { json: { status: false, error: "Nope" } },
      { json: { hello: 1 } },
      { body: "{not json", headers: { "content-type": "application/json" } }
    );
    const whys = [];
    for (let index = 0; index < 4; index++) {
      const error = await failure(downloadReport(vrm, QUERY));
      expect(error).toMatchObject({ code: "api_error", httpStatus: 200, route: "reports.download" });
      whys.push(error?.why);
    }
    expect(whys).toEqual([
      "No data; Try later",
      "Nope",
      "VRM sent JSON instead of a report file",
      "VRM sent JSON instead of a report file"
    ]);
  });

  it("sanitises VRM's words in a JSON body but leaves the cap to errorResult (regression: WS1 F4)", async () => {
    // This module knows no secrets: cutting here could split one before the registry redacts it.
    fake.onReports("GET", "/download", { json: { errors: [`\u202e${"x".repeat(1000)}`, "y"] } });
    const error = await failure(downloadReport(vrm, QUERY));
    expect(error?.why).toBe(`${"x".repeat(1000)}; y`);
  });

  it("maps the live 400 for ranges over 365 days to bad_request with VRM's message", async () => {
    const fixture = loadFixture("reports", "download-400-days");
    fake.onReports("GET", "/download", { status: fixture.status ?? 400, json: fixture.body });
    const error = await failure(downloadReport(vrm, QUERY));
    expect(error).toMatchObject({ code: "bad_request", httpStatus: 400 });
    expect(error?.why).toBe(
      "The selected period is longer than the maximum of 365 days. Please select a shorter period."
    );
  });

  it("maps 429 without Retry-After (as the Reports API sends it) to rate_limited", async () => {
    fake.onReports("GET", "/download", { status: 429, json: { success: false, errors: ["Rate limit exceeded"] } });
    const error = await failure(downloadReport(vrm, QUERY));
    expect(error).toMatchObject({ code: "rate_limited", retryable: true, retryAfterSeconds: undefined });
  });

  it("refuses a site outside VRM_ALLOWED_SITES before any request", async () => {
    const error = await failure(downloadReport(client([1]), QUERY));
    expect(error?.code).toBe("site_not_allowed");
    expect(fake.requests).toHaveLength(0);
  });

  it("passes the cancellation signal through", async () => {
    fake.onReports("GET", "/download", { hang: true });
    const controller = new AbortController();
    const pending = downloadReport(vrm, QUERY, controller.signal);
    controller.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
  });
});

const BODY = { start: 1796059526, end: 1796664326, siteIds: [151734], timezone: "Africa/Casablanca" };

describe("getProductionReport", () => {
  it("POSTs the range, sites and zone as JSON with report_format=json and validates the demo-live body", async () => {
    const fixture = loadFixture("reports", "production-report");
    fake.onReports("POST", "/production-report", { json: fixture.body });
    const response = await getProductionReport(vrm, BODY);
    expect(response.data).toEqual(ProductionReportResponse.parse(fixture.body));
    const [request] = fake.requests;
    expect(request?.query.toString()).toBe("");
    expect(JSON.parse(request?.body ?? "")).toEqual({ ...BODY, report_format: "json" });
    expect(request?.headers.get("content-type")).toBe("application/json");
  });

  it("never sends an empty siteIds list (VRM would report every site of the user)", async () => {
    const error = await failure(getProductionReport(vrm, { ...BODY, siteIds: [] }));
    expect(error).toMatchObject({
      code: "bad_request",
      what: "siteIds must name at least one site",
      route: "reports.productionReport"
    });
    expect(fake.requests).toHaveLength(0);
  });

  it("keeps only allowed sites in the rows when VRM_ALLOWED_SITES is set", async () => {
    fake.onReports("POST", "/production-report", { json: loadFixture("reports", "production-report-all-sites").body });
    const response = await getProductionReport(client([151734, 219742]), { ...BODY, siteIds: [151734, 219742] });
    expect(response.data.data.map((site) => site.siteId)).toEqual([151734, 219742]);
  });

  it("refuses a request naming a site outside VRM_ALLOWED_SITES", async () => {
    const error = await failure(getProductionReport(client([151734]), { ...BODY, siteIds: [151734, 9] }));
    expect(error?.code).toBe("site_not_allowed");
    expect(fake.requests).toHaveLength(0);
  });

  it("treats status:false or a missing data array as invalid_response", async () => {
    fake.onReports("POST", "/production-report", { json: { status: false, data: [] } }, { json: { status: true } });
    expect((await failure(getProductionReport(vrm, BODY)))?.code).toBe("invalid_response");
    expect((await failure(getProductionReport(vrm, BODY)))?.code).toBe("invalid_response");
    expect(fake.requests).toHaveLength(2);
  });
});

describe("getAlarmsReport", () => {
  it("POSTs paging, sites and zone as JSON and validates the demo-live empty report", async () => {
    const fixture = loadFixture("reports", "alarms-report-empty");
    fake.onReports("POST", "/alarms-report", { json: fixture.body });
    const response = await getAlarmsReport(vrm, { ...BODY, pageSize: 20, pageNumber: 2 });
    expect(response.data).toEqual({ status: true, data: [] });
    expect(JSON.parse(fake.requests[0]?.body ?? "")).toEqual({
      ...BODY,
      pageSize: 20,
      pageNumber: 2,
      report_format: "json"
    });
  });

  it("accepts rows with any fields (the spec leaves them open)", () => {
    expect(
      AlarmsReportResponse.parse({ status: true, data: [{ siteId: 1, anything: { nested: true } }] }).data
    ).toEqual([{ siteId: 1, anything: { nested: true } }]);
  });

  it("never sends an empty siteIds list", async () => {
    const error = await failure(getAlarmsReport(vrm, { ...BODY, siteIds: [], pageSize: 1, pageNumber: 1 }));
    expect(error).toMatchObject({ code: "bad_request", route: "reports.alarmsReport" });
  });

  it("drops rows without an allowed site id when VRM_ALLOWED_SITES is set (fail closed)", async () => {
    fake.onReports("POST", "/alarms-report", {
      json: {
        status: true,
        data: [
          { siteId: 151734, a: 1 },
          { siteId: 5, a: 2 },
          { "Site ID": 151734, a: 3 }
        ]
      }
    });
    const response = await getAlarmsReport(client([151734]), { ...BODY, pageSize: 10, pageNumber: 1 });
    expect(response.data.data).toEqual([{ siteId: 151734, a: 1 }]);
  });
});
