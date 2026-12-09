/**
 * stats tools through a real MCP client: contract against the listed outputSchema on demo-live
 * fixtures, time handling, the error matrix, the site allowlist and token hygiene.
 */
import { describe, expect, it } from "vitest";
import { connectHttp } from "../../test/support/clients.js";
import { assertMatchesOutputSchema } from "../../test/support/contract.js";
import { loadFixture } from "../../test/support/fixtures.js";
import { registrationHost } from "../../test/support/host.js";
import { TEST_TOKEN, testServer } from "../../test/support/server.js";
import { register } from "./stats.js";
import type { TestServer } from "../../test/support/server.js";
import type { CallToolResult } from "@modelcontextprotocol/client";
import { structuredOf } from "../../test/support/tool-error.js";
import { localIsoIn } from "../../test/support/zone.js";

const SITE = 151734;
const NOW_S = Date.UTC(2026, 11, 7, 12) / 1000;
const ME = { success: true, user: { id: 22, name: "Demo User" } };
const CASABLANCA = "Africa/Casablanca";

interface Call {
  readonly server: TestServer;
  readonly result: CallToolResult;
}

async function call(
  name: string,
  args: Record<string, unknown>,
  script: (server: TestServer) => void,
  env: Record<string, string> = { VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: "stats" }
): Promise<Call & { tool: unknown }> {
  const server = testServer(env);
  script(server);
  const { client, close } = await connectHttp(server.factory, "modern");
  try {
    const { tools } = await client.listTools();
    const result = await client.callTool({ name, arguments: args });
    server.fake.assertNoTokenLeak(result);
    return { server, result, tool: tools.find((tool) => tool.name === name) };
  } finally {
    await close();
  }
}

const withZone = (server: TestServer, timezone = CASABLANCA) =>
  server.fake
    .on("GET", "/users/me", { json: ME })
    .on("GET", "/users/22/installations", { json: { success: true, records: [{ idSite: SITE, timezone }] } });
const data = (result: CallToolResult) => (structuredOf(result) as { data: Record<string, unknown> }).data;
const error = (result: CallToolResult) => (structuredOf(result) as { error: Record<string, unknown> }).error;

describe("vrm_get_stats", () => {
  it("returns the demo-live series (contract test against the listed outputSchema)", async () => {
    const fixture = loadFixture("stats", "live-feed-hours");
    expect(fixture.provenance.kind).toBe("demo-live");
    const { server, result, tool } = await call("vrm_get_stats", { idSite: SITE }, (s) => {
      withZone(s).on("GET", `/installations/${SITE}/stats`, { json: fixture.body });
    });
    assertMatchesOutputSchema(tool as never, structuredOf(result));
    const dto = data(result);
    expect(dto).toMatchObject({ idSite: SITE, type: "live_feed", interval: "hours", detail: "summary" });
    expect(dto.range).toEqual({
      start: localIsoIn(CASABLANCA, (NOW_S - 86400) * 1000),
      end: localIsoIn(CASABLANCA, NOW_S * 1000),
      timeZone: CASABLANCA,
      tzSource: "site",
      preset: null
    });
    const series = dto.series as Record<string, unknown>[];
    expect(series.map((one) => [one.code, one.hasData, one.total, one.pointCount])).toEqual([
      ["Pdc", true, 2699.917, 24],
      ["bs", true, 2395.727, 24],
      ["bv", true, 326.763, 24],
      ["total_solar_yield", false, 0, 0],
      ["total_consumption", false, 0, 0],
      ["total_genset", false, 0, 0],
      ["grid_history_to", false, 0, 0],
      ["grid_history_from", false, 0, 0],
      ["iOI1", false, null, 0]
    ]);
    expect(series[0]).toMatchObject({
      instance: null,
      min: 110.803,
      max: 113.867,
      mean: 112.497,
      last: {
        ts: localIsoIn(CASABLANCA, Date.UTC(2026, 11, 7, 16, 25, 26)),
        value: 113.708,
        min: null,
        max: null
      },
      downsampled: false
    });
    const stats = server.fake.requestsTo(`/installations/${SITE}/stats`)[0];
    expect(stats?.query.toString()).toBe(`type=live_feed&interval=hours&start=${NOW_S - 86400}&end=${NOW_S}`);
    expect((structuredOf(result) as { meta: unknown }).meta).toEqual({
      demo: false,
      asOf: "2026-12-07T12:00:00.000Z",
      stale: false,
      cached: false
    });
  });

  it("resolves presets in the site's zone and passes custom codes and showInstance", async () => {
    const { server, result } = await call(
      "vrm_get_stats",
      {
        idSite: SITE,
        type: "custom",
        interval: "15mins",
        preset: "yesterday",
        attributeCodes: ["bs", "bv"],
        showInstance: true,
        detail: "full"
      },
      (s) => {
        withZone(s, "Europe/Amsterdam").on("GET", `/installations/${SITE}/stats`, {
          json: loadFixture("stats", "custom-bs-bv").body
        });
      }
    );
    expect(result.isError).toBeUndefined();
    const query = server.fake.requestsTo(`/installations/${SITE}/stats`)[0]?.query;
    // Amsterdam is UTC+1 in December under every tzdata release: yesterday is 05T23:00Z to 06T23:00Z.
    expect(query?.get("start")).toBe(String(Date.UTC(2026, 11, 5, 23) / 1000));
    expect(query?.get("end")).toBe(String(Date.UTC(2026, 11, 6, 23) / 1000));
    expect(query?.getAll("attributeCodes[]")).toEqual(["bs", "bv"]);
    expect(query?.get("show_instance")).toBe("1");
    expect(data(result)).toMatchObject({ detail: "full", range: { preset: "yesterday" } });
  });

  it("falls back to UTC when the site's zone cannot be read, and says so", async () => {
    const { result } = await call("vrm_get_stats", { idSite: SITE, start: NOW_S - 3600, end: NOW_S }, (s) => {
      s.fake
        .on("GET", "/users/me", { json: ME })
        .on("GET", "/users/22/installations", { status: 403, json: { success: false, errors: "no" } })
        .on("GET", `/installations/${SITE}/stats`, { json: loadFixture("stats", "kwh-days").body });
    });
    expect(data(result).range).toEqual({
      start: "2026-12-07T11:00:00+00:00",
      end: "2026-12-07T12:00:00+00:00",
      timeZone: "UTC",
      tzSource: "utc-fallback",
      preset: null
    });
  });

  it.each([
    [{ start: NOW_S * 1000 }, "start looks like milliseconds", "Pass Unix seconds: start=1796644800."],
    [{ preset: "today", end: NOW_S }, "Conflicting time range", "Pass either preset or start/end, not both."],
    [
      { type: "custom" },
      "attributeCodes is required for type=custom",
      'Pass attributeCodes, e.g. ["bs", "Pdc"], or choose another type.'
    ]
  ])("rejects %j before calling VRM", async (args, message, hint) => {
    const { server, result } = await call("vrm_get_stats", { idSite: SITE, ...args }, () => undefined);
    expect(result.isError).toBe(true);
    expect(error(result)).toMatchObject({ code: "bad_request", message, hint, retryable: false });
    expect(server.fake.requests).toHaveLength(0);
  });

  it("rejects a range longer than the interval allows, after resolving the zone", async () => {
    const { server, result } = await call(
      "vrm_get_stats",
      { idSite: SITE, interval: "15mins", start: NOW_S - 32 * 86400 },
      withZone
    );
    expect(error(result)).toMatchObject({
      code: "bad_request",
      why: "32 days requested; interval=15mins allows at most 31 days",
      retryable: false
    });
    expect(server.fake.requestsTo(`/installations/${SITE}/stats`)).toHaveLength(0);
  });

  it.each([
    [401, "auth", { json: { success: false, errors: "Invalid token" } }],
    [403, "forbidden", { json: { success: false, errors: "No access" } }],
    [404, "not_found", { json: { success: false, errors: "Not found" } }],
    [429, "rate_limited", { json: { success: false, errors: "Slow down" }, headers: { "retry-after": "120" } }],
    [503, "upstream_unavailable", { body: "<html>down</html>", headers: { "content-type": "text/html" } }],
    [200, "api_error", { json: { success: false, errors: "Invalid type" } }]
  ])("maps HTTP %i to %s", async (status, code, reply) => {
    const { result } = await call("vrm_get_stats", { idSite: SITE }, (s) => {
      withZone(s).on("GET", `/installations/${SITE}/stats`, { status, ...reply });
    });
    expect(result.isError).toBe(true);
    expect(error(result).code).toBe(code);
    expect(error(result).retryable).toBe(code === "rate_limited" || code === "upstream_unavailable");
    if (code === "rate_limited") expect(error(result).retryAfterSeconds).toBe(120);
  });

  it("refuses a site outside VRM_ALLOWED_SITES without calling the stats endpoint", async () => {
    const { server, result } = await call("vrm_get_stats", { idSite: SITE }, withZone, {
      VRM_TOKEN: TEST_TOKEN,
      VRM_TOOLSETS: "stats",
      VRM_ALLOWED_SITES: "1"
    });
    expect(error(result)).toMatchObject({ code: "site_not_allowed", retryable: false });
    expect(server.fake.requestsTo(`/installations/${SITE}/stats`)).toHaveLength(0);
  });

  it("labels demo data and never returns the demo token", async () => {
    const { result } = await call(
      "vrm_get_stats",
      { idSite: SITE },
      (s) => {
        s.fake.withDemoLogin();
        withZone(s).on("GET", `/installations/${SITE}/stats`, { json: loadFixture("stats", "forecast").body });
      },
      { VRM_DEMO: "1", VRM_TOOLSETS: "stats" }
    );
    expect((structuredOf(result) as { meta: { demo: boolean } }).meta.demo).toBe(true);
  });

  it("explains output_too_large with a hint to use summary", async () => {
    const many = Array.from({ length: 2000 }, (_, index) => [
      Date.UTC(2026, 11, 1) + index * 60_000,
      index,
      index,
      index
    ]);
    const { result } = await call(
      "vrm_get_stats",
      { idSite: SITE, detail: "full" },
      (s) => {
        withZone(s).on("GET", `/installations/${SITE}/stats`, {
          json: { success: true, records: { bs: many }, totals: { bs: 1 } }
        });
      },
      { VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: "stats", VRM_MAX_OUTPUT_BYTES: "50000" }
    );
    expect(error(result)).toMatchObject({
      code: "output_too_large",
      retryable: false,
      hint: "Use detail=summary, a shorter range, a coarser interval or fewer attributeCodes."
    });
  });
});

describe("vrm_get_overall_stats", () => {
  it("returns the demo-live period totals (contract test)", async () => {
    const fixture = loadFixture("stats", "overall-kwh");
    const { server, result, tool } = await call("vrm_get_overall_stats", { idSite: SITE }, (s) => {
      s.fake.on("GET", `/installations/${SITE}/overallstats`, { json: fixture.body });
    });
    assertMatchesOutputSchema(tool as never, structuredOf(result));
    expect(data(result)).toEqual({
      idSite: SITE,
      type: "kwh",
      locationWithheld: 0,
      periods: [
        { period: "today", totals: [{ code: "kwh", total: null, percent: 0 }] },
        { period: "week", totals: [{ code: "kwh", total: 0.018, percent: 100 }] },
        { period: "month", totals: [{ code: "kwh", total: 0.018, percent: 100 }] },
        { period: "year", totals: [{ code: "kwh", total: 391.049, percent: 100 }] }
      ]
    });
    expect(server.fake.requests.map((request) => `${request.path}?${request.query.toString()}`)).toEqual([
      `/installations/${SITE}/overallstats?type=kwh`
    ]);
  });

  it("requires attributeCodes for type=custom and maps 403", async () => {
    const custom = await call("vrm_get_overall_stats", { idSite: SITE, type: "custom" }, () => undefined);
    expect(error(custom.result)).toMatchObject({
      code: "bad_request",
      message: "attributeCodes is required for type=custom",
      retryable: false
    });
    expect(custom.server.fake.requests).toHaveLength(0);
    const forbidden = await call("vrm_get_overall_stats", { idSite: SITE, type: "venus" }, (s) => {
      s.fake.on("GET", `/installations/${SITE}/overallstats`, { status: 403, json: { success: false, errors: "no" } });
    });
    expect(error(forbidden.result)).toMatchObject({ code: "forbidden", retryable: false });
  });

  it("rejects the legacy period names as type (they are response keys)", async () => {
    const { server, result } = await call("vrm_get_overall_stats", { idSite: SITE, type: "today" }, () => undefined);
    expect(result.isError).toBe(true);
    expect(structuredOf(result)).toBeUndefined();
    expect((result.content as { text: string }[])[0]?.text).toMatch(
      /^Input validation error: Invalid arguments for tool vrm_get_overall_stats: type: Invalid option: expected one of "venus"\|/
    );
    expect(server.fake.requests).toHaveLength(0);
  });
});

describe("stats registration", () => {
  it("registers both tools in the stats toolset and nothing from the legacy adapter", () => {
    const host = registrationHost();
    register(host);
    expect(host.queued.map((tool) => [tool.name, tool.toolset])).toEqual([
      ["vrm_get_stats", "stats"],
      ["vrm_get_overall_stats", "stats"]
    ]);
    for (const tool of host.queued) expect(tool.output.shape).not.toHaveProperty("endpoint");
  });
});
