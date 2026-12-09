import { beforeEach, describe, expect, it } from "vitest";
import { ManualClock } from "../../../test/support/clock.js";
import { FAKE_BASE_URLS, FakeVrm } from "../../../test/support/fake-vrm.js";
import { loadFixture } from "../../../test/support/fixtures.js";
import type { VrmError } from "../errors.js";
import { VrmHttp } from "../http.js";
import { WIDGETS } from "../routes.js";
import {
  canaryExitCode,
  canaryVerdict,
  DEMO_CANARY_PROBES,
  DEMO_CANARY_SITE,
  getWidget,
  GraphEntry,
  runWidgetCanary,
  StatesEntry,
  ValueEntry,
  WIDGETS_VERIFIED_AT,
  widgetQuery,
  WidgetResponse
} from "./widgets.js";
import type { CanaryResult } from "./widgets.js";
import type { VrmClient } from "../http.js";

const SITE = 151734;
const path = (widget: string) => `/installations/${SITE}/widgets/${widget}`;
const EMPTY = { success: true, records: { data: [], meta: [] } };

let fake: FakeVrm;
let vrm: VrmHttp;

beforeEach(() => {
  fake = new FakeVrm();
  vrm = new VrmHttp({
    auth: { kind: "token", token: "tok-abcdef", tokenKind: "Token" },
    timeoutMs: 1000,
    cache: false,
    retry: { maxRetries: 0, baseMs: 0, capMs: 0, maxRetryAfterMs: 0 },
    testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS, clock: new ManualClock() }
  });
});

describe("widget allowlist", () => {
  const verification = loadFixture("widgets", "verification");
  const body = verification.body as {
    verifiedAt: string;
    idSite: number;
    results: { widget: string; status: number }[];
    removed: { widget: string; status: number }[];
  };

  it("is exactly the set of names that answered 200 on the live demo, on the recorded date", () => {
    expect(verification.provenance.kind).toBe("demo-live");
    expect(body.verifiedAt).toBe(WIDGETS_VERIFIED_AT);
    expect(body.results.map((row) => row.widget)).toEqual([...WIDGETS]);
    expect(body.results.every((row) => row.status === 200)).toBe(true);
  });

  it("leaves out the widgets VRM has removed", () => {
    expect(body.removed).toEqual([expect.objectContaining({ widget: "MeteorologicalSensor", status: 404 })]);
    for (const gone of body.removed) expect(WIDGETS).not.toContain(gone.widget);
  });

  it("has one demo canary probe per widget, with the instances used for the verification", () => {
    expect(DEMO_CANARY_SITE).toBe(body.idSite);
    expect(DEMO_CANARY_PROBES.map((probe) => probe.widget)).toEqual([...WIDGETS]);
    const verified = verification.body as { results: { widget: string; query: Record<string, unknown> }[] };
    for (const [index, probe] of DEMO_CANARY_PROBES.entries()) {
      const query = (verified.results[index] as { query: Record<string, unknown> }).query;
      expect(probe.instance).toBe(query.instance);
      expect(probe.attributeCodes).toEqual(query["attributeCodes[]"]);
    }
  });
});

describe("widgetQuery", () => {
  it("sends only the fields that are set, with attributeCodes as a repeated array key", () => {
    expect(widgetQuery({ idSite: 1, widget: "Status" })).toEqual({
      instance: undefined,
      start: undefined,
      end: undefined,
      "attributeCodes[]": undefined
    });
    expect(
      widgetQuery({ idSite: 1, widget: "Graph", instance: 0, start: 10, end: 20, attributeCodes: ["SOC", "V"] })
    ).toEqual({ instance: 0, start: 10, end: 20, "attributeCodes[]": ["SOC", "V"] });
  });
});

describe("getWidget", () => {
  it("calls the widget route with the query and validates every captured demo response", async () => {
    for (const name of [
      "battery-summary",
      "tank-summary",
      "vebus-state",
      "graph-voltage-soc",
      "ev-charger-summary-no-instance"
    ]) {
      const fixture = loadFixture("widgets", name);
      expect(fixture.provenance.kind).toBe("demo-live");
      expect(WidgetResponse.safeParse(fixture.body).success, name).toBe(true);
    }
    const graph = loadFixture("widgets", "graph-voltage-soc");
    fake.on("GET", path("Graph"), { json: graph.body });
    const response = await getWidget(vrm, {
      idSite: SITE,
      widget: "Graph",
      instance: 288,
      start: 1796660764,
      end: 1796661364,
      attributeCodes: ["V", "SOC"]
    });
    expect(response.data).toEqual(WidgetResponse.parse(graph.body));
    const [request] = fake.requests;
    expect(request?.path).toBe(path("Graph"));
    expect(request?.query.getAll("attributeCodes[]")).toEqual(["V", "SOC"]);
    expect(request?.query.get("instance")).toBe("288");
    expect(request?.query.get("start")).toBe("1796660764");
    expect(request?.query.get("end")).toBe("1796661364");
  });

  it("sends no query parameters for a bare widget call", async () => {
    fake.on("GET", path("Status"), { json: EMPTY });
    await getWidget(vrm, { idSite: SITE, widget: "Status" });
    expect(fake.requests[0]?.query.toString()).toBe("");
  });

  it("reads PHP empty arrays as empty objects", async () => {
    fake.on("GET", path("Status"), { json: { success: true, records: { data: [], meta: [], enums: [] } } });
    const response = await getWidget(vrm, { idSite: SITE, widget: "Status" });
    expect(response.data.records).toEqual({ data: {}, meta: {}, enums: {} });
  });

  it("only treats an empty array as an empty object", async () => {
    for (const data of [[1], ""]) {
      fake.on("GET", path("Status"), { json: { success: true, records: { data } } });
      const error = await getWidget(vrm, { idSite: SITE, widget: "Status" }).catch((e: unknown) => e);
      expect((error as VrmError).code, JSON.stringify(data)).toBe("invalid_response");
    }
  });

  it("turns an unexpected shape into invalid_response", async () => {
    fake.on("GET", path("Status"), { json: { success: true, records: { data: "nope" } } });
    const error = await getWidget(vrm, { idSite: SITE, widget: "Status" }).catch((e: unknown) => e);
    expect((error as VrmError).code).toBe("invalid_response");
  });

  it("maps a retired widget (404 Child not found) to not_found", async () => {
    fake.on("GET", path("Status"), { status: 404, json: { success: false, errors: 'Child "Status" not found.' } });
    const error = await getWidget(vrm, { idSite: SITE, widget: "Status" }).catch((e: unknown) => e);
    expect((error as VrmError).code).toBe("not_found");
  });

  it("passes the cancellation signal through", async () => {
    fake.on("GET", path("Status"), { hang: true });
    const controller = new AbortController();
    const pending = getWidget(vrm, { idSite: SITE, widget: "Status" }, controller.signal);
    controller.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
  });
});

describe("entry schemas", () => {
  it("tell the three VRM shapes apart", () => {
    const value = { code: "V", secondsAgo: 3, rawValue: "13.4" };
    const states = { "0": { "0": "9", "1": 1796577918, "2": 1796577971 } };
    const graph = [[1796577915, 99.8, "extra column"]];
    expect([ValueEntry, StatesEntry, GraphEntry].map((schema) => schema.safeParse(value).success)).toEqual([
      true,
      false,
      false
    ]);
    expect([ValueEntry, StatesEntry, GraphEntry].map((schema) => schema.safeParse(states).success)).toEqual([
      false,
      true,
      false
    ]);
    expect([ValueEntry, StatesEntry, GraphEntry].map((schema) => schema.safeParse(graph).success)).toEqual([
      false,
      false,
      true
    ]);
  });

  it("rejects state maps keyed by anything but interval numbers", () => {
    expect(StatesEntry.safeParse({ hasOldData: { "0": 1, "1": 2, "2": 3 } }).success).toBe(false);
  });
});

describe("runWidgetCanary", () => {
  const probes = [
    { widget: "Status" as const, instance: 257 },
    { widget: "BatterySummary" as const },
    { widget: "TankSummary" as const },
    { widget: "DCMeter" as const }
  ];

  it("classifies ok, removed (404), shape changes and other errors, and fails the run", async () => {
    fake
      .on("GET", path("Status"), { json: EMPTY })
      .on("GET", path("BatterySummary"), { status: 404, json: { success: false, errors: "Child not found." } })
      .on("GET", path("TankSummary"), { json: { success: true, records: { data: 7 } } })
      .on("GET", path("DCMeter"), { status: 403, json: { success: false, errors: "forbidden" } });
    const report = await runWidgetCanary(vrm, SITE, probes);
    expect(report.verdict).toBe("fail");
    expect(report.results.map((result) => [result.widget, result.status])).toEqual([
      ["Status", "ok"],
      ["BatterySummary", "removed"],
      ["TankSummary", "shape_changed"],
      ["DCMeter", "error"]
    ]);
    expect(report.results[0]?.detail).toBeNull();
    expect(report.results[1]?.detail).toContain("Child not found.");
    expect(fake.requests.map((request) => request.query.get("instance"))).toEqual(["257", null, null, null]);
  });

  it("passes when every widget answers, even with a transient error on one", async () => {
    fake
      .on("GET", path("Status"), { json: EMPTY })
      .on("GET", path("BatterySummary"), { json: EMPTY })
      .on("GET", path("TankSummary"), { status: 429, headers: { "retry-after": "1" }, json: { success: false } })
      .on("GET", path("DCMeter"), { json: EMPTY });
    const report = await runWidgetCanary(vrm, SITE, probes);
    expect(report.verdict).toBe("pass");
    expect(report.results.map((result) => result.status)).toEqual(["ok", "ok", "error", "ok"]);
  });

  it("reports failures that are not VrmErrors, including non-Error throws", async () => {
    // A client whose every call rejects with `reason`, which on purpose need not be an Error.
    const throwing = (reason: unknown): VrmClient => {
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the canary must survive non-Error rejections
      const reject = () => Promise.reject(reason);
      return { demo: false, request: reject, getJson: reject };
    };
    const fromError = await runWidgetCanary(throwing(new TypeError("boom")), SITE, [{ widget: "Status" }]);
    expect(fromError).toEqual({
      verdict: "inconclusive",
      results: [{ widget: "Status", status: "error", detail: "boom" }]
    });
    const fromString = await runWidgetCanary(throwing("plain"), SITE, [{ widget: "Status" }]);
    expect(fromString.results[0]?.detail).toBe("plain");
    // Only a VrmError's code counts: a foreign error that happens to carry code "not_found" is not a removal.
    const lookalike = Object.assign(new Error("lookalike"), { code: "not_found" });
    expect((await runWidgetCanary(throwing(lookalike), SITE, [{ widget: "Status" }])).results[0]?.status).toBe("error");
  });
});

describe("canaryExitCode", () => {
  it("maps verdicts to distinct exit codes, failing only on a real change", () => {
    expect([canaryExitCode("pass"), canaryExitCode("fail"), canaryExitCode("inconclusive")]).toEqual([0, 1, 2]);
  });
});

describe("canaryVerdict", () => {
  const row = (status: CanaryResult["status"]): CanaryResult => ({ widget: "Status", status, detail: null });

  it("fails on any removal or shape change", () => {
    expect(canaryVerdict([row("ok"), row("removed")])).toBe("fail");
    expect(canaryVerdict([row("error"), row("shape_changed")])).toBe("fail");
  });

  it("is inconclusive with no results or only errors", () => {
    expect(canaryVerdict([])).toBe("inconclusive");
    expect(canaryVerdict([row("error"), row("error")])).toBe("inconclusive");
  });

  it("passes when at least one widget answered and none is gone", () => {
    expect(canaryVerdict([row("ok")])).toBe("pass");
    expect(canaryVerdict([row("error"), row("ok")])).toBe("pass");
  });
});
