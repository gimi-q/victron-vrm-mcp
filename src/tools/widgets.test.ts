/**
 * vrm_get_widget through a real MCP client: contract against the listed outputSchema on demo-live
 * fixtures, argument validation, the error matrix, the site allowlist, demo labelling and token
 * leaks. Mapping details are tested in src/dto/widgets.test.ts.
 */
import { describe, expect, it } from "vitest";
import { connectHttp } from "../../test/support/clients.js";
import { assertMatchesOutputSchema } from "../../test/support/contract.js";
import { loadFixture } from "../../test/support/fixtures.js";
import { registrationHost } from "../../test/support/host.js";
import { TEST_TOKEN, testServer } from "../../test/support/server.js";
import { formatLocalIso } from "../time.js";
import { WIDGETS } from "../vrm/routes.js";
import { register } from "./widgets.js";
import type { FakeReply } from "../../test/support/fake-vrm.js";
import { structuredOf } from "../../test/support/tool-error.js";

const SITE = 151734;
const WIDGET_ENV = { VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: "widgets" };
const path = (widget: string) => `/installations/${SITE}/widgets/${widget}`;

async function widgetCall(env: Record<string, string> = WIDGET_ENV) {
  const server = testServer(env);
  const { client, close } = await connectHttp(server.factory, "modern");
  const { tools } = await client.listTools();
  const tool = tools.find((candidate) => candidate.name === "vrm_get_widget");
  const call = async (args: Record<string, unknown>) => {
    try {
      return await client.callTool({ name: "vrm_get_widget", arguments: args });
    } finally {
      await close();
    }
  };
  return { server, tool, call };
}

interface Structured {
  data: Record<string, unknown>;
  meta: Record<string, unknown>;
}
interface ErrorStructured {
  error: {
    code: string;
    retryable: boolean;
    retryAfterSeconds?: number;
    hint: string;
    httpStatus?: number;
    why?: string;
  };
}

describe("vrm_get_widget", () => {
  it("returns normalised records for BatterySummary (contract test, demo-live fixture)", async () => {
    const fixture = loadFixture("widgets", "battery-summary");
    const { server, tool, call } = await widgetCall();
    server.fake.on("GET", path("BatterySummary"), { json: fixture.body });
    const result = await call({ idSite: SITE, widget: "BatterySummary", instance: 288 });
    expect(result.isError).toBeUndefined();
    assertMatchesOutputSchema(tool!, structuredOf(result));
    const { data, meta } = structuredOf(result) as Structured;
    expect(meta).toEqual({ demo: false, asOf: "2026-12-07T12:00:00.000Z", stale: false, cached: false });
    expect(data).toMatchObject({
      idSite: SITE,
      widget: "BatterySummary",
      instance: 288,
      series: [],
      raw: null,
      note: null
    });
    expect((data.records as { code: string }[])[8]).toEqual({
      idDataAttribute: 47,
      code: "V",
      description: "Voltage",
      formattedValue: "13.39 V",
      rawValue: 13.39,
      unit: "V",
      ts: "2026-12-07T11:59:34+00:00",
      endTs: null
    });
    expect(server.fake.requests[0]?.query.get("instance")).toBe("288");
    server.fake.assertNoTokenLeak(result);
  });

  it("returns Graph series for a range and sends attribute codes, start and end", async () => {
    const fixture = loadFixture("widgets", "graph-voltage-soc");
    const { server, tool, call } = await widgetCall();
    server.fake.on("GET", path("Graph"), { json: fixture.body });
    const result = await call({
      idSite: SITE,
      widget: "Graph",
      instance: 288,
      attributeCodes: ["V", "SOC"],
      start: 1796660764000,
      end: 1796661364,
      maxPoints: 4
    });
    assertMatchesOutputSchema(tool!, structuredOf(result));
    const { data } = structuredOf(result) as Structured;
    // 10 points per series, evenly downsampled to maxPoints=4 (VRM sent 3-minute steps).
    const ts = [
      "2026-12-07T16:31:22+00:00",
      "2026-12-07T16:34:22+00:00",
      "2026-12-07T16:37:22+00:00",
      "2026-12-07T16:40:22+00:00"
    ];
    expect(data.series).toEqual([
      {
        idDataAttribute: 47,
        code: "V",
        description: "Voltage",
        unit: "V",
        pointsTotal: 10,
        points: ts.map((one) => ({ ts: one, value: 13.65 }))
      },
      {
        idDataAttribute: 51,
        code: "SOC",
        description: "State of charge",
        unit: "%",
        pointsTotal: 10,
        points: ts.map((one) => ({ ts: one, value: 99.9 }))
      }
    ]);
    expect(data.records).toEqual([]);
    expect(data.downsampled).toBe(true);
    const query = server.fake.requests[0]?.query;
    expect(query?.getAll("attributeCodes[]")).toEqual(["V", "SOC"]);
    expect([query?.get("start"), query?.get("end")]).toEqual(["1796660764", "1796661364"]);
  });

  it("returns state intervals with labels and the raw payload on request", async () => {
    const fixture = loadFixture("widgets", "vebus-state");
    const { server, tool, call } = await widgetCall({ ...WIDGET_ENV, VRM_LOCATION_PRECISION: "exact" });
    server.fake.on("GET", path("VeBusState"), { json: fixture.body });
    const result = await call({ idSite: SITE, widget: "VeBusState", instance: 257, includeRaw: true });
    assertMatchesOutputSchema(tool!, structuredOf(result));
    const { data } = structuredOf(result) as Structured;
    const records = data.records as { formattedValue: string; rawValue: number; ts: string; endTs: string }[];
    expect(records.map((record) => [record.formattedValue, record.rawValue])).toEqual([
      ["Inverting", 9],
      ["Absorption", 4],
      ["Inverting", 9],
      ["Absorption", 4],
      ["Inverting", 9],
      ["Absorption", 4]
    ]);
    expect(records[0]).toEqual({
      idDataAttribute: 40,
      code: "S",
      description: "VE.Bus state",
      formattedValue: "Inverting",
      rawValue: 9,
      unit: null,
      ts: "2026-12-06T17:31:20+00:00",
      endTs: "2026-12-06T17:32:19+00:00"
    });
    // includeRaw returns the parsed payload: data and enums as VRM sent them, meta reduced to its declared keys.
    const sent = (fixture.body as { records: { data: unknown; enums: unknown } }).records;
    expect(data.raw).toEqual({
      data: sent.data,
      enums: sent.enums,
      meta: { "40": { code: "S", description: "VE.Bus state", formatWithUnit: "%s" } }
    });
  });

  it("fits a full day of state changes in the default output budget (regression: live VeBusState had 939)", async () => {
    const intervals = Object.fromEntries(
      Array.from({ length: 939 }, (_, index) => [
        String(index),
        { "0": index % 2 === 0 ? "9" : "4", "1": 1796578000 + index * 90, "2": 1796578090 + index * 90 }
      ])
    );
    const { server, tool, call } = await widgetCall();
    server.fake.on("GET", path("VeBusState"), {
      json: {
        success: true,
        records: {
          data: { "40": intervals },
          enums: { "40": { "4": "Absorption", "9": "Inverting" } },
          meta: { "40": { code: "S", description: "VE.Bus state" } }
        }
      }
    });
    const result = await call({ idSite: SITE, widget: "VeBusState", instance: 257 });
    expect(result.isError).toBeUndefined();
    assertMatchesOutputSchema(tool!, structuredOf(result));
    const { data } = structuredOf(result) as Structured;
    expect((data.records as unknown[]).length).toBe(50);
    expect(data.downsampled).toBe(true);
    expect((data.records as { ts: string }[]).at(-1)?.ts).toBe(formatLocalIso((1796578000 + 938 * 90) * 1000, "UTC"));
  });

  it("explains an empty answer without an instance (demo-live fixture)", async () => {
    const fixture = loadFixture("widgets", "ev-charger-summary-no-instance");
    const { server, call } = await widgetCall();
    server.fake.on("GET", path("EvChargerSummary"), { json: fixture.body });
    const result = await call({ idSite: SITE, widget: "EvChargerSummary" });
    const { data } = structuredOf(result) as Structured;
    expect(data).toEqual({
      idSite: SITE,
      timeZone: "UTC",
      widget: "EvChargerSummary",
      instance: null,
      records: [],
      series: [],
      downsampled: false,
      note: "VRM returned no values. Most widgets need the device instance: take it from the site's system overview.",
      raw: null
    });
    expect(server.fake.requests[0]?.query.toString()).toBe("");
  });

  it("refuses Graph without attributeCodes before calling VRM", async () => {
    const { server, call } = await widgetCall();
    const result = await call({ idSite: SITE, widget: "Graph" });
    expect(result.isError).toBe(true);
    expect((structuredOf(result) as ErrorStructured).error.code).toBe("bad_request");
    expect((result.content as { text: string }[])[0]?.text).toMatch(/widget Graph needs attributeCodes/);
    expect(server.fake.requests).toHaveLength(0);
  });

  it("refuses a reversed range, even when one bound is in milliseconds", async () => {
    const { server, call } = await widgetCall();
    const result = await call({ idSite: SITE, widget: "Status", start: 1796661364000, end: 1796660764 });
    expect((structuredOf(result) as ErrorStructured).error).toMatchObject({
      code: "bad_request",
      why: "start must be before end",
      retryable: false
    });
    expect(server.fake.requests).toHaveLength(0);
  });

  it("refuses GPS attribute codes and includeRaw unless VRM_LOCATION_PRECISION=exact (ADR-005)", async () => {
    for (const [args, why] of [
      [
        { idSite: SITE, widget: "Graph", attributeCodes: ["lt", "lg"] },
        "attributeCodes lt, lg are location data; VRM_LOCATION_PRECISION is none, use vrm_get_site_location instead"
      ],
      [
        { idSite: SITE, widget: "Status", includeRaw: true },
        "includeRaw needs VRM_LOCATION_PRECISION=exact (it is none): raw VRM payloads can contain GPS coordinates"
      ]
    ] as const) {
      const { server, call } = await widgetCall();
      const result = await call(args);
      expect((structuredOf(result) as ErrorStructured).error).toMatchObject({ code: "bad_request", why });
      expect(server.fake.requests).toHaveLength(0);
    }
    const { server, call } = await widgetCall({ ...WIDGET_ENV, VRM_LOCATION_PRECISION: "exact" });
    server.fake.on("GET", path("Graph"), {
      json: { success: true, records: { data: { "4": [[1796600000, 44.715512]] } } }
    });
    const result = await call({ idSite: SITE, widget: "Graph", attributeCodes: ["lt"] });
    expect(JSON.stringify(structuredOf(result))).toContain("44.715512");
  });

  it("hides GPS values inside an ordinary widget by default and rounds them at city", async () => {
    const body = {
      success: true,
      records: {
        data: {
          "4": {
            code: "lt",
            rawValue: 44.715512,
            formattedValue: "44.71551 LAT",
            formatWithUnit: "%.5F LAT",
            secondsAgo: 1
          },
          "47": { code: "V", rawValue: "13.39", formattedValue: "13.39 V", formatWithUnit: "%.2F V", secondsAgo: 1 }
        },
        meta: { "4": { code: "lt", description: "Latitude" }, "47": { code: "V", description: "Voltage" } }
      }
    };
    const hidden = await widgetCall();
    hidden.server.fake.on("GET", path("Status"), { json: body });
    const none = await hidden.call({ idSite: SITE, widget: "Status" });
    expect(JSON.stringify(none)).not.toMatch(/44\.7/);
    expect(((structuredOf(none) as Structured).data.records as { code: string }[]).map((r) => r.code)).toEqual(["V"]);
    const rounded = await widgetCall({ ...WIDGET_ENV, VRM_LOCATION_PRECISION: "city" });
    rounded.server.fake.on("GET", path("Status"), { json: body });
    const city = await rounded.call({ idSite: SITE, widget: "Status" });
    expect((structuredOf(city) as Structured).data.records).toContainEqual(
      expect.objectContaining({ code: "lt", rawValue: 44.72 })
    );
    expect(JSON.stringify(city)).not.toContain("44.715");
  });

  it("withholds a Graph series VRM returns under a bare id without metadata (fail closed)", async () => {
    const { server, call } = await widgetCall();
    server.fake.on("GET", path("Graph"), {
      json: { success: true, records: { data: { "4": [[1796600000, 44.715512]] } } }
    });
    const result = await call({ idSite: SITE, widget: "Graph", attributeCodes: ["pos"] });
    const { data } = structuredOf(result) as Structured;
    expect(data.series).toEqual([]);
    expect(JSON.stringify(result)).not.toContain("44.715");
    expect(data.note).toMatch(/without VRM metadata withheld/);
  });

  it("rejects a widget name outside the verified list at the schema", async () => {
    const { server, call } = await widgetCall();
    const result = await call({ idSite: SITE, widget: "MeteorologicalSensor" });
    expect(result.isError).toBe(true);
    expect(structuredOf(result)).toBeUndefined();
    expect((result.content as { text: string }[])[0]?.text).toBe(
      `Input validation error: Invalid arguments for tool vrm_get_widget: widget: Invalid option: expected one of ${WIDGETS.map(
        (name) => `"${name}"`
      ).join("|")}`
    );
    expect(server.fake.requests).toHaveLength(0);
  });

  const failures: [string, FakeReply, string, Partial<ErrorStructured["error"]>][] = [
    ["401", { status: 401, json: { success: false, errors: "Invalid token" } }, "auth", { retryable: false }],
    [
      "403",
      { status: 403, json: { success: false, errors: "You don't have sufficient rights" } },
      "forbidden",
      { retryable: false }
    ],
    [
      "404",
      { status: 404, json: { success: false, errors: 'Child "Status" not found.' } },
      "not_found",
      { retryable: false }
    ],
    [
      "429",
      { status: 429, headers: { "retry-after": "120" }, json: { success: false } },
      "rate_limited",
      { retryable: true, retryAfterSeconds: 120 }
    ],
    [
      "503",
      { status: 503, body: "<html>maintenance</html>", headers: { "content-type": "text/html" } },
      "upstream_unavailable",
      { retryable: true }
    ],
    [
      "success:false",
      { json: { success: false, errors: "Something broke" } },
      "api_error",
      { retryable: false, why: "Something broke" }
    ]
  ];
  for (const [label, reply, code, extra] of failures) {
    it(`maps VRM ${label} to ${code}`, async () => {
      const { server, call } = await widgetCall();
      server.fake.on("GET", path("Status"), reply);
      const result = await call({ idSite: SITE, widget: "Status", instance: 257 });
      expect(result.isError).toBe(true);
      const { error } = structuredOf(result) as ErrorStructured;
      expect(error).toMatchObject({ code, ...extra });
      server.fake.assertNoTokenLeak(result);
    });
  }

  it("uses its own hint when a widget is gone", async () => {
    const { server, call } = await widgetCall();
    server.fake.on("GET", path("Status"), { status: 404, json: { success: false } });
    const result = await call({ idSite: SITE, widget: "Status" });
    expect((structuredOf(result) as ErrorStructured).error).toMatchObject({
      code: "not_found",
      hint: "Check idSite. If the site exists, VRM may have retired this widget; report it in an issue."
    });
  });

  it("tells the model how to shrink a result over the output budget", async () => {
    const points = Array.from({ length: 2000 }, (_, index) => [1796600000 + index * 60, index]);
    const { server, call } = await widgetCall({ ...WIDGET_ENV, VRM_MAX_OUTPUT_BYTES: "20000" });
    server.fake.on("GET", path("Graph"), {
      json: {
        success: true,
        records: { data: { "51": points }, meta: { "51": { code: "SOC", description: "State of charge" } } }
      }
    });
    const result = await call({ idSite: SITE, widget: "Graph", attributeCodes: ["SOC"], maxPoints: 2000 });
    const { error } = structuredOf(result) as ErrorStructured;
    expect(error).toMatchObject({
      code: "output_too_large",
      retryable: false,
      hint: "Ask for fewer attributeCodes, a lower maxPoints, a shorter range or includeRaw=false."
    });
  });

  it("refuses a site outside VRM_ALLOWED_SITES without calling VRM", async () => {
    const { server, call } = await widgetCall({ ...WIDGET_ENV, VRM_ALLOWED_SITES: "1" });
    const result = await call({ idSite: SITE, widget: "Status" });
    expect((structuredOf(result) as ErrorStructured).error.code).toBe("site_not_allowed");
    expect(server.fake.requests).toHaveLength(0);
  });

  it("labels demo data and never returns the demo token", async () => {
    const fixture = loadFixture("widgets", "tank-summary");
    const { server, call } = await widgetCall({ VRM_DEMO: "1", VRM_TOOLSETS: "widgets" });
    server.fake.withDemoLogin().on("GET", path("TankSummary"), { json: fixture.body });
    const result = await call({ idSite: SITE, widget: "TankSummary", instance: 20 });
    expect((structuredOf(result) as Structured).meta.demo).toBe(true);
    server.fake.assertNoTokenLeak(result);
  });

  it("lists every verified widget name in its input schema and description", async () => {
    const { tool, call } = await widgetCall();
    await call({ idSite: SITE, widget: "Status" }).catch(() => undefined);
    const widget = (tool!.inputSchema.properties as Record<string, { enum?: string[] }>).widget;
    expect(widget?.enum).toEqual([...WIDGETS]);
    for (const name of WIDGETS) expect(tool!.description).toContain(name);
  });

  it("is not listed unless the widgets toolset is enabled", async () => {
    const { tool, call } = await widgetCall({ VRM_TOKEN: TEST_TOKEN });
    await call({ idSite: SITE, widget: "Status" }).catch(() => undefined);
    expect(tool).toBeUndefined();
  });
});

describe("widgets domain registration", () => {
  it("registers the dispatcher in the widgets toolset, on the new core", () => {
    const host = registrationHost();
    register(host);
    expect(host.queued.map((tool) => [tool.name, tool.toolset])).toEqual([["vrm_get_widget", "widgets"]]);
    for (const tool of host.queued) expect(tool.output.shape).not.toHaveProperty("endpoint");
  });
});
