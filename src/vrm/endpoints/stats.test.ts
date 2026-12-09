import { beforeEach, describe, expect, it } from "vitest";
import { ManualClock } from "../../../test/support/clock.js";
import { FAKE_BASE_URLS, FakeVrm } from "../../../test/support/fake-vrm.js";
import { loadFixture } from "../../../test/support/fixtures.js";
import { VrmError } from "../errors.js";
import { VrmHttp } from "../http.js";
import {
  OVERALL_STATS_TYPES,
  OverallStatsResponse,
  STATS_INTERVALS,
  STATS_TYPES,
  StatsResponse,
  getOverallStats,
  getSiteTimeZone,
  getStats,
  resolveSiteTimeZone
} from "./stats.js";
import type { VrmClient } from "../http.js";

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

describe("spec enums (StatsCommand.yaml and OverallStatsCommand.yaml, 2026-12-07)", () => {
  it("lists every documented stats type and interval", () => {
    expect(STATS_TYPES).toEqual([
      "venus",
      "dc_inputs",
      "live_feed",
      "consumption",
      "solar_yield",
      "kwh",
      "generator",
      "generator-runtime",
      "custom",
      "forecast"
    ]);
    expect(STATS_INTERVALS).toEqual(["15mins", "hours", "2hours", "days", "weeks", "months", "years"]);
  });

  it("lists the overallstats types, which have no forecast or dc_inputs and no period names", () => {
    expect(OVERALL_STATS_TYPES).toEqual([
      "venus",
      "live_feed",
      "consumption",
      "solar_yield",
      "kwh",
      "generator",
      "generator-runtime",
      "custom"
    ]);
  });
});

describe("getStats", () => {
  it("sends the documented query, with repeated attributeCodes[] and show_instance only when asked", async () => {
    const fixture = loadFixture("stats", "custom-bs-bv");
    fake.on("GET", "/installations/151734/stats", { json: fixture.body });
    const response = await getStats(vrm, {
      idSite: 151734,
      type: "custom",
      interval: "15mins",
      start: 1796653526,
      end: 1796664326,
      attributeCodes: ["bs", "bv"]
    });
    expect(response.data).toEqual(StatsResponse.parse(fixture.body));
    const [request] = fake.requests;
    expect(request?.method).toBe("GET");
    expect([...(request?.query ?? [])]).toEqual([
      ["type", "custom"],
      ["interval", "15mins"],
      ["start", "1796653526"],
      ["end", "1796664326"],
      ["attributeCodes[]", "bs"],
      ["attributeCodes[]", "bv"]
    ]);
  });

  it("adds show_instance=1 when showInstance is true and omits it when false", async () => {
    fake.on("GET", "/installations/1/stats", { json: loadFixture("stats", "venus-show-instance").body });
    const base = { idSite: 1, type: "venus", interval: "hours", start: 1, end: 2 } as const;
    await getStats(vrm, { ...base, showInstance: true });
    await getStats(vrm, { ...base, showInstance: false });
    expect(fake.requests.map((request) => request.query.get("show_instance"))).toEqual(["1", null]);
  });

  it.each([
    "live-feed-hours",
    "kwh-days",
    "venus-show-instance",
    "custom-bs-bv",
    "generator-runtime-empty",
    "dc-inputs-empty",
    "forecast"
  ])("accepts the demo-live response %s", (name) => {
    const fixture = loadFixture("stats", name);
    expect(fixture.provenance.kind).toBe("demo-live");
    expect(StatsResponse.safeParse(fixture.body).success).toBe(true);
  });

  it("accepts per-instance records keyed by instance id, and missing totals", () => {
    const parsed = StatsResponse.parse({
      success: true,
      records: { "3": { instance: 3, stats: { bs: [[1, 50]] } } }
    });
    expect(parsed.totals).toBeUndefined();
  });

  it("turns an unexpected shape into invalid_response", async () => {
    fake.on("GET", "/installations/1/stats", { json: { success: true, records: { bs: "nope" } } });
    const error = await failure(getStats(vrm, { idSite: 1, type: "venus", interval: "hours", start: 1, end: 2 }));
    expect(error?.code).toBe("invalid_response");
  });

  it("passes the cancellation signal through", async () => {
    fake.on("GET", "/installations/1/stats", { hang: true });
    const controller = new AbortController();
    const pending = getStats(vrm, { idSite: 1, type: "venus", interval: "hours", start: 1, end: 2 }, controller.signal);
    controller.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
  });
});

describe("getOverallStats", () => {
  it("sends type and attributeCodes[] only (the spec has no start/end)", async () => {
    const fixture = loadFixture("stats", "overall-kwh");
    fake.on("GET", "/installations/151734/overallstats", { json: fixture.body });
    const response = await getOverallStats(vrm, { idSite: 151734, type: "custom", attributeCodes: ["kwh"] });
    expect(response.data).toEqual(OverallStatsResponse.parse(fixture.body));
    expect(fake.requests[0]?.query.toString()).toBe("type=custom&attributeCodes%5B%5D=kwh");
  });

  it.each(["overall-venus", "overall-kwh", "overall-legacy-today"])("accepts the demo-live response %s", (name) => {
    expect(OverallStatsResponse.safeParse(loadFixture("stats", name).body).success).toBe(true);
  });

  it("rejects a non-empty records array", () => {
    expect(OverallStatsResponse.safeParse({ success: true, records: [1] }).success).toBe(false);
  });

  it("passes the cancellation signal through", async () => {
    fake.on("GET", "/installations/1/overallstats", { hang: true });
    const controller = new AbortController();
    const pending = getOverallStats(vrm, { idSite: 1, type: "kwh" }, controller.signal);
    controller.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
  });
});

const ME = { success: true, user: { id: 22, name: "Demo" } };
const sites = (...records: object[]) => ({ success: true, records });

describe("getSiteTimeZone", () => {
  it("reads the zone of the requested site from the user's installation list", async () => {
    fake.on("GET", "/users/me", { json: ME }).on("GET", "/users/22/installations", {
      json: sites({ idSite: 9, timezone: "UTC" }, { idSite: 7, timezone: " Europe/Paris " })
    });
    expect(await getSiteTimeZone(vrm, 7)).toBe("Europe/Paris");
    expect(fake.requests.map((request) => `${request.path}?${request.query.toString()}`)).toEqual([
      "/users/me?",
      "/users/22/installations?idSite=7"
    ]);
  });

  it.each([
    ["the site is missing", sites({ idSite: 9, timezone: "UTC" })],
    ["the zone is null", sites({ idSite: 7, timezone: null })],
    ["the zone is absent", sites({ idSite: 7 })],
    ["the zone is blank", sites({ idSite: 7, timezone: "  " })]
  ])("returns undefined when %s", async (_why, body) => {
    fake.on("GET", "/users/me", { json: ME }).on("GET", "/users/22/installations", { json: body });
    expect(await getSiteTimeZone(vrm, 7)).toBeUndefined();
  });

  it("passes the signal to both requests", async () => {
    fake.on("GET", "/users/me", { json: ME }).on("GET", "/users/22/installations", { hang: true });
    const controller = new AbortController();
    const pending = getSiteTimeZone(vrm, 7, controller.signal);
    await Promise.resolve();
    controller.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
  });
});

describe("resolveSiteTimeZone", () => {
  it("uses the site's zone when the runtime knows it", async () => {
    fake
      .on("GET", "/users/me", { json: ME })
      .on("GET", "/users/22/installations", { json: sites({ idSite: 7, timezone: "Pacific/Chatham" }) });
    expect(await resolveSiteTimeZone(vrm, 7)).toEqual({ timeZone: "Pacific/Chatham", source: "site" });
  });

  it("falls back to UTC for an unknown zone, a missing site or a VRM error other than auth", async () => {
    fake
      .on("GET", "/users/me", { json: ME })
      .on(
        "GET",
        "/users/22/installations",
        { json: sites({ idSite: 7, timezone: "Mars/Olympus" }) },
        { json: sites() },
        { status: 403, json: { success: false, errors: "no" } }
      );
    const fallback = { timeZone: "UTC", source: "utc-fallback" };
    expect(await resolveSiteTimeZone(vrm, 7)).toEqual(fallback);
    expect(await resolveSiteTimeZone(vrm, 7)).toEqual(fallback);
    expect(await resolveSiteTimeZone(vrm, 7)).toEqual(fallback);
  });

  it("falls back to UTC when VRM_ALLOWED_SITES refuses the site (the tool's own call reports it)", async () => {
    fake.on("GET", "/users/me", { json: ME });
    expect(await resolveSiteTimeZone(client([1]), 7)).toEqual({ timeZone: "UTC", source: "utc-fallback" });
  });

  it("rethrows a rejected token, a cancellation and errors that are not VRM errors", async () => {
    fake.on("GET", "/users/me", { status: 401, json: { success: false, errors: "bad token" } });
    expect((await failure(resolveSiteTimeZone(vrm, 7)))?.code).toBe("auth");

    const controller = new AbortController();
    const aborted: VrmClient = {
      demo: false,
      request: () => Promise.reject(new Error("unused")),
      getJson: () => {
        controller.abort();
        return Promise.reject(new VrmError("network"));
      }
    };
    expect((await failure(resolveSiteTimeZone(aborted, 7, controller.signal)))?.code).toBe("network");

    const broken: VrmClient = { ...aborted, getJson: () => Promise.reject(new TypeError("bug")) };
    await expect(resolveSiteTimeZone(broken, 7)).rejects.toThrow("bug");
  });
});
