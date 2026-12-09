/**
 * Fleet tools (toolset fleet) through a real MCP client against the fake VRM, on mock fleets of
 * 10, 1,000 and 5,000 sites with the manual clock: bulk endpoints first, the per-site pass on the
 * shared rate limiter, the time budget with partial results and a resume cursor, progress
 * notifications, dry runs, and the error paths.
 */
import { describe, expect, it } from "vitest";
import { ENV, INSTALLATIONS_PATH, call, callOk, mockFleet, siteOf, withFleet } from "../../test/support-g/call.js";
import { loadFixture } from "../../test/support/fixtures.js";
import { testServer } from "../../test/support/server.js";
import type { MockSite } from "../../test/support-g/call.js";
import type { FakeReply, FakeVrm, RecordedRequest } from "../../test/support/fake-vrm.js";

const NOW = Date.UTC(2026, 11, 7, 12);
const NOW_S = NOW / 1000;
const ALARM_LOG = loadFixture("alarms", "alarm-log");
const SEARCH = "/installation-data-attributes";
const STATS = /^\/installations\/\d+\/stats$/;
const LOG = /^\/installations\/\d+\/alarm-log$/;
const FORBIDDEN: FakeReply = { status: 403, json: { success: false, errors: "No admin rights" } };

/** SoC of a mock site: 5 % to 99 %, a function of its id. */
const socOf = (idSite: number) => 5 + (idSite % 95);

/** Per-site stats: one 15-minute bs point, 30 minutes old. */
const statsReply = (request: RecordedRequest): FakeReply => ({
  json: { success: true, records: { bs: [[(NOW_S - 1800) * 1000, socOf(siteOf(request.path))]] }, totals: {} }
});

/** Bulk search pages over the given sites (count per page from the request). */
function searchReply(sites: readonly MockSite[]) {
  return (request: RecordedRequest): FakeReply => {
    const page = Number(request.query.get("page"));
    const count = Number(request.query.get("count"));
    const records = sites.slice((page - 1) * count, page * count).map((site) => ({
      idSite: site.idSite,
      description: site.name,
      lastTimestamp: NOW_S - 60,
      value_bs: String(socOf(site.idSite))
    }));
    return { json: { success: true, records, attributes: [{ idDataAttribute: 51, code: "bs" }] } };
  };
}

const perSiteRequests = (fake: FakeVrm, pattern: RegExp) =>
  fake.requests.filter((request) => pattern.test(request.path));

describe("vrm_fleet_alarm_summary", () => {
  it("summarises a 10-site fleet from the bulk installation list alone (2 requests)", async () => {
    const sites = mockFleet(10, NOW_S);
    const { structured, server } = await callOk(
      "vrm_fleet_alarm_summary",
      {},
      (fake) => {
        withFleet(fake, sites);
      },
      {
        at: NOW
      }
    );
    expect(structured.data).toEqual({
      timeZone: "UTC",
      fleetSites: 10,
      sitesWithAlarms: 1,
      activeAlarms: 4,
      sites: [{ idSite: 100_003, name: "Site 3", activeAlarms: 4, lastSeen: "2026-12-07T11:59:57+00:00" }],
      coverage: { sitesTotal: 10, sitesDone: 10, sitesFailed: 0, status: "complete", nextCursor: null }
    });
    expect(server.fake.requests.map((request) => request.path)).toEqual(["/users/me", INSTALLATIONS_PATH]);
    expect(server.fake.requestsTo(INSTALLATIONS_PATH)[0]?.query.get("extended")).toBe("1");
  });

  it("reads alarm texts per alarmed site with details=true, most alarms first", async () => {
    const sites = mockFleet(40, NOW_S);
    const active = {
      success: true,
      records: [
        { idAlarm: 1, started: NOW_S - 600, cleared: null, isActive: 1, description: "Low SoC", device: "Battery" }
      ],
      num_records: 1
    };
    const { structured, server, progress } = await callOk(
      "vrm_fleet_alarm_summary",
      { details: true },
      (fake) => {
        withFleet(fake, sites);
        fake.on("GET", LOG, (request) =>
          siteOf(request.path) === 100_013 ? { json: ALARM_LOG.body } : { json: active }
        );
      },
      { at: NOW, progress: true }
    );
    expect(structured.data.sitesWithAlarms).toBe(4);
    expect(structured.data.sites.map((site: { idSite: number }) => site.idSite)).toEqual([
      100_003, 100_023, 100_013, 100_033
    ]);
    expect(structured.data.sites[0].alarms).toEqual(["Low SoC (Battery)"]);
    // Site 13's demo-live log has only cleared events.
    expect(structured.data.sites[2]).toMatchObject({ idSite: 100_013, activeAlarms: 2, alarms: [] });
    expect(structured.data.coverage).toEqual({
      sitesTotal: 4,
      sitesDone: 4,
      sitesFailed: 0,
      status: "complete",
      nextCursor: null
    });
    expect(perSiteRequests(server.fake, LOG).map((request) => Object.fromEntries(request.query))).toEqual(
      Array.from({ length: 4 }, () => ({ page: "1", count: "20" }))
    );
    // Throttled: the manual clock stands still between sites, so the first and the final one pass.
    expect(progress.map((update) => [update.progress, update.total])).toEqual([
      [1, 4],
      [4, 4]
    ]);
    expect(progress[0]?.message).toBe("Alarm log: 1 of 4 sites");
  });

  it("lists failed sites without texts and counts them", async () => {
    const sites = mockFleet(10, NOW_S);
    const { structured } = await callOk(
      "vrm_fleet_alarm_summary",
      { details: true },
      (fake) => {
        withFleet(fake, sites);
        fake.on("GET", LOG, FORBIDDEN);
      },
      { at: NOW }
    );
    // A failed read has no alarms field, not an empty list that would read as "no alarm texts".
    expect(structured.data.sites[0]).toMatchObject({ idSite: 100_003 });
    expect(structured.data.sites[0]).not.toHaveProperty("alarms");
    expect(structured.data.coverage).toMatchObject({ sitesFailed: 1, status: "complete" });
  });

  // Regression (live demo smoke 2026-12-08): one demo site sent "tags": false and the whole
  // summary failed with invalid_response.
  it("answers when a site sends its tags as a boolean", async () => {
    const sites = mockFleet(4, NOW_S).map((site, index) => ({ ...site, tags: index === 3 ? false : [] }));
    const { structured } = await callOk(
      "vrm_fleet_alarm_summary",
      {},
      (fake) => {
        withFleet(fake, sites);
      },
      { at: NOW }
    );
    expect(structured.data).toMatchObject({ fleetSites: 4, sitesWithAlarms: 1 });
  });

  it("caps the listed sites at limit, keeping the totals", async () => {
    const sites = mockFleet(1000, NOW_S);
    const { structured } = await callOk(
      "vrm_fleet_alarm_summary",
      { limit: 5 },
      (fake) => {
        withFleet(fake, sites);
      },
      {
        at: NOW
      }
    );
    expect(structured.data).toMatchObject({ fleetSites: 1000, sitesWithAlarms: 100, activeAlarms: 300 });
    expect(structured.data.sites).toHaveLength(5);
    expect(structured.data.sites.every((site: { activeAlarms: number }) => site.activeAlarms === 4)).toBe(true);
  });

  // Regression WS3 F1 (probe P7): the cursor was bound to the alarmed sites, so one unrelated site
  // gaining an alarm between pages made the resume fail.
  it("resumes the details pass after a site gained an alarm between pages", async () => {
    let sites = mockFleet(3000, NOW_S);
    const server = testServer(ENV);
    server.clock.current = NOW;
    server.fake.on("GET", "/users/me", () => ({ json: { success: true, user: { id: 22, name: "x" } } }));
    server.fake.on("GET", INSTALLATIONS_PATH, () => ({ json: { success: true, records: sites } }));
    server.fake.on("GET", LOG, { json: { success: true, records: [], num_records: 0 } });
    const first = await callOk(
      "vrm_fleet_alarm_summary",
      { details: true, limit: 500, maxSeconds: 5 },
      () => undefined,
      {
        server
      }
    );
    const cursor = first.structured.data.coverage.nextCursor as string;
    expect(first.structured.data.coverage).toMatchObject({ sitesTotal: 300, status: "time" });
    server.clock.current = NOW + 180_000; // past the 2-minute site-list cache
    sites = sites.map((site, index) => (index === 2999 ? { ...site, alarm: true, num_alarms: 1 } : site));
    const second = await callOk(
      "vrm_fleet_alarm_summary",
      { details: true, limit: 500, maxSeconds: 300, cursor },
      () => undefined,
      { server }
    );
    // The new site sits above the cursor, so it is simply read; every listed site is covered.
    expect(second.structured.data.coverage).toMatchObject({
      sitesTotal: 301,
      sitesDone: 301,
      status: "complete",
      nextCursor: null
    });
  });

  it("prices the details pass with dryRun and reads no alarm log", async () => {
    const sites = mockFleet(5000, NOW_S);
    const { structured, server } = await callOk(
      "vrm_fleet_alarm_summary",
      { details: true, dryRun: true },
      (fake) => {
        withFleet(fake, sites);
      },
      { at: NOW }
    );
    // 500 alarmed sites, of which the default limit lists 50: only those are read, all in the burst.
    expect(structured.data.estimate).toEqual({
      requests: 50,
      seconds: 6,
      calls: "Dry run read: user, site list. The run adds 50 alarm-log requests, 1 per site."
    });
    expect(structured.data.coverage).toEqual({
      sitesTotal: 50,
      sitesDone: 0,
      sitesFailed: 0,
      status: "time",
      nextCursor: null
    });
    expect(perSiteRequests(server.fake, LOG)).toHaveLength(0);
  });

  it("fails on a rejected token during the details pass", async () => {
    const result = await call(
      "vrm_fleet_alarm_summary",
      { details: true },
      (fake) => {
        withFleet(fake, mockFleet(10, NOW_S));
        fake.on("GET", LOG, { status: 401, json: { success: false, errors: "Invalid token" } });
      },
      { at: NOW }
    );
    expect(result.structured.error.code).toBe("auth");
  });

  it("maps a failing installation list to the error contract", async () => {
    const result = await call("vrm_fleet_alarm_summary", {}, (fake) => {
      withFleet(fake, []);
      fake.on("GET", INSTALLATIONS_PATH, { status: 502, body: "<html>down</html>" });
    });
    expect(result.structured.error).toMatchObject({ code: "upstream_unavailable", retryable: true });
  });
});

describe("vrm_fleet_soc_overview", () => {
  it("answers a 5,000-site fleet with 5 bulk pages when the token has admin rights", async () => {
    const sites = mockFleet(5000, NOW_S);
    const { structured, server } = await callOk(
      "vrm_fleet_soc_overview",
      { limit: 3 },
      (fake) => {
        withFleet(fake, sites);
        fake.on("GET", SEARCH, searchReply(sites.slice(0, 4999)));
        fake.on("GET", STATS, statsReply);
      },
      { at: NOW }
    );
    const pages = server.fake.requestsTo(SEARCH).map((request) => Object.fromEntries(request.query));
    expect(pages).toEqual([1, 2, 3, 4, 5].map((page) => ({ query: "bs>=0", page: String(page), count: "1000" })));
    // The one site the search did not return is read on its own.
    expect(perSiteRequests(server.fake, STATS).map((request) => siteOf(request.path))).toEqual([104_999]);
    const socs = sites.map((site) => socOf(site.idSite));
    expect(structured.data).toMatchObject({
      withSoc: 5000,
      low: socs.filter((soc) => soc < 20).length,
      minSocPercent: 5,
      meanSocPercent: Math.round((socs.reduce((sum, soc) => sum + soc, 0) / 5000) * 10) / 10,
      // Fleet-wide: 4,999 sites from the bulk search plus the one read on its own (regression WS2 F6).
      coverage: { sitesTotal: 5000, sitesDone: 5000, sitesFailed: 0, status: "complete", nextCursor: null }
    });
    // 100035 % 95 === 0: the lowest SoC, every 95 ids; the site read on its own is timed by its stats.
    expect(structured.data.sites).toEqual([
      { idSite: 100_035, name: "Site 35", socPercent: 5, at: "2026-12-07T11:59:00+00:00" },
      { idSite: 100_130, name: "Site 130", socPercent: 5, at: "2026-12-07T11:59:00+00:00" },
      { idSite: 100_225, name: "Site 225", socPercent: 5, at: "2026-12-07T11:59:00+00:00" }
    ]);
  });

  it("reads each site of a 10-site fleet when the search is refused (403)", async () => {
    const sites = mockFleet(10, NOW_S);
    const { structured, server } = await callOk(
      "vrm_fleet_soc_overview",
      { lowSocPercent: 70 },
      (fake) => {
        withFleet(fake, sites);
        fake.on("GET", SEARCH, FORBIDDEN);
        fake.on("GET", STATS, statsReply);
      },
      { at: NOW }
    );
    const first = perSiteRequests(server.fake, STATS)[0];
    expect(Object.fromEntries(first?.query ?? [])).toEqual({
      type: "custom",
      interval: "15mins",
      start: String(NOW_S - 7200),
      end: String(NOW_S),
      "attributeCodes[]": "bs"
    });
    // 100000 % 95 is 60, so the ten sites hold SoC 65 to 74 %.
    expect(structured.data).toMatchObject({
      withSoc: 10,
      low: 5,
      minSocPercent: 65,
      meanSocPercent: 69.5,
      coverage: { sitesTotal: 10, sitesDone: 10, status: "complete" }
    });
    expect(structured.data.sites[0]).toEqual({
      idSite: 100_000,
      name: "Site 0",
      socPercent: 65,
      at: "2026-12-07T11:30:00+00:00"
    });
  });

  it("stops a 1,000-site per-site pass at maxSeconds and resumes it to the end, each site once", async () => {
    const sites = mockFleet(1000, NOW_S);
    const server = testServer(ENV);
    server.clock.current = NOW;
    const script = (fake: FakeVrm) => {
      withFleet(fake, sites);
      fake.on("GET", SEARCH, FORBIDDEN);
      fake.on("GET", STATS, statsReply);
    };
    script(server.fake);
    const read: number[] = [];
    const statuses: string[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 20; page += 1) {
      const { structured } = await callOk(
        "vrm_fleet_soc_overview",
        { maxSeconds: 30, limit: 500, ...(cursor === undefined ? {} : { cursor }) },
        () => undefined,
        { server }
      );
      read.push(...structured.data.sites.map((site: { idSite: number }) => site.idSite));
      statuses.push(structured.data.coverage.status);
      cursor = structured.data.coverage.nextCursor ?? undefined;
      if (cursor === undefined) break;
    }
    // The first page has the burst of 200, later pages about 30 s / 0.33 s = 91 sites each.
    expect(statuses[0]).toBe("time");
    expect(statuses.at(-1)).toBe("complete");
    expect(statuses.length).toBeGreaterThan(5);
    expect(read.toSorted((a, b) => a - b)).toEqual(sites.map((site) => site.idSite));
    // The limiter slept between requests: the shared bucket paced the pass.
    expect(server.clock.sleeps.every((ms) => ms > 0)).toBe(true);
    expect(server.clock.sleeps.length).toBeGreaterThan(700);
  });

  it("prices the per-site pass with dryRun, reading no site", async () => {
    const sites = mockFleet(1000, NOW_S);
    const { structured, server } = await callOk(
      "vrm_fleet_soc_overview",
      { dryRun: true },
      (fake) => {
        withFleet(fake, sites);
        fake.on("GET", SEARCH, FORBIDDEN);
      },
      { at: NOW }
    );
    expect(structured.data).toMatchObject({
      withSoc: 0,
      sites: [],
      estimate: {
        requests: 1000,
        seconds: 265,
        calls: "Dry run read: user, site list, 1 refused bulk search. The run adds 1000 stats requests, 1 per site."
      }
    });
    expect(perSiteRequests(server.fake, STATS)).toHaveLength(0);
  });

  it("prices a 5,000-site admin fleet from the first bulk page only (regression WS3 F4)", async () => {
    const sites = mockFleet(5000, NOW_S);
    const { structured, server } = await callOk(
      "vrm_fleet_soc_overview",
      { dryRun: true },
      (fake) => {
        withFleet(fake, sites);
        fake.on("GET", SEARCH, searchReply(sites));
      },
      { at: NOW }
    );
    // Before the fix the dry run paged through all 5 bulk pages.
    expect(server.fake.requestsTo(SEARCH)).toHaveLength(1);
    expect(perSiteRequests(server.fake, STATS)).toHaveLength(0);
    expect(structured.data.estimate).toEqual({
      requests: 4004,
      seconds: 1257,
      calls:
        "Dry run read: user, site list, 1 bulk search page. The run adds 4 more bulk search pages and 4000 stats requests, 1 per site; an upper bound, as later bulk pages may cover some of these sites."
    });
    expect(structured.data.withSoc).toBe(0);
  });

  it("prices a resumed run from the full bulk search, which the cursor is bound to", async () => {
    const sites = mockFleet(1500, NOW_S);
    const server = testServer(ENV);
    server.clock.current = NOW;
    withFleet(server.fake, sites);
    server.fake.on("GET", SEARCH, searchReply(sites.slice(0, 1100)));
    server.fake.on("GET", STATS, statsReply);
    const first = await callOk("vrm_fleet_soc_overview", { maxSeconds: 5 }, () => undefined, { server });
    const cursor = first.structured.data.coverage.nextCursor as string;
    expect(first.structured.data.coverage.status).toBe("time");
    const { structured } = await callOk(
      "vrm_fleet_soc_overview",
      { maxSeconds: 5, cursor, dryRun: true },
      () => undefined,
      {
        server
      }
    );
    // A dry run that read only the first page would count 500 sites too many as left to read.
    const left = 1500 - first.structured.data.coverage.sitesDone;
    expect(structured.data.coverage).toMatchObject({ sitesTotal: 1500, nextCursor: cursor });
    expect(structured.data.estimate.calls).toBe(
      `Dry run read: user, site list, 2 bulk search pages. The run adds ${left} stats requests, 1 per site.`
    );
  });

  it("prices exactly when the first bulk page covers the fleet", async () => {
    const sites = mockFleet(10, NOW_S);
    const { structured, server } = await callOk(
      "vrm_fleet_soc_overview",
      { dryRun: true },
      (fake) => {
        withFleet(fake, sites);
        fake.on("GET", SEARCH, searchReply(sites.slice(0, 8)));
      },
      { at: NOW }
    );
    expect(server.fake.requestsTo(SEARCH)).toHaveLength(1);
    expect(structured.data.estimate).toEqual({
      requests: 2,
      seconds: 1,
      calls: "Dry run read: user, site list, 1 bulk search page. The run adds 2 stats requests, 1 per site."
    });
  });

  it("reports throttled, increasing progress for the per-site pass", async () => {
    const server = testServer(ENV);
    server.clock.current = NOW;
    withFleet(server.fake, mockFleet(203, NOW_S));
    server.fake.on("GET", SEARCH, FORBIDDEN);
    server.fake.on("GET", STATS, statsReply);
    const { progress } = await callOk("vrm_fleet_soc_overview", { maxSeconds: 300 }, () => undefined, {
      server,
      progress: true
    });
    const values = progress.map((update) => update.progress);
    expect(values[0]).toBe(1);
    expect(values.at(-1)).toBe(203);
    expect(values.every((value, index) => index === 0 || value > (values[index - 1] as number))).toBe(true);
    // The burst sites finish at one clock instant (only the first is sent); the limiter-paced ones
    // past it move the clock, so a few more go out, never one per site.
    expect(values.length).toBeGreaterThanOrEqual(3);
    expect(values.length).toBeLessThan(10);
    expect(progress.at(-1)?.message).toBe("SoC: 203 of 203 sites");
  });

  it("refuses a cursor once the fleet has changed, and a cursor of the other tool", async () => {
    const sites = mockFleet(10, NOW_S);
    const script = (fake: FakeVrm) => {
      withFleet(fake, sites.slice(0, 9));
      fake.on("GET", SEARCH, FORBIDDEN);
    };
    const changed = await call("vrm_fleet_soc_overview", { cursor: "v1:soc:00000000:3:0:" }, script, { at: NOW });
    expect(changed.structured.error).toMatchObject({
      code: "bad_request",
      why: "the list of sites changed since it was issued"
    });
    const other = await call("vrm_fleet_soc_overview", { cursor: "v1:alarms:00000000:3:0:" }, script, { at: NOW });
    expect(other.structured.error.why).toBe("it belongs to another tool (alarms)");
  });

  it("stops at a VRM rate limit and hands back a cursor", async () => {
    const sites = mockFleet(10, NOW_S);
    const { structured } = await callOk(
      "vrm_fleet_soc_overview",
      {},
      (fake) => {
        withFleet(fake, sites);
        fake.on("GET", SEARCH, FORBIDDEN);
        fake.on("GET", STATS, (request) =>
          siteOf(request.path) === 100_005
            ? { status: 429, json: { success: false, errors: "Too many" }, headers: { "retry-after": "60" } }
            : statsReply(request)
        );
      },
      { at: NOW }
    );
    expect(structured.data.coverage.status).toBe("rate_limited");
    expect(structured.data.coverage.nextCursor).toMatch(/^v1:soc:[0-9a-f]{8}:\d+:\d+:(\d+,)*5(,\d+)*$/);
  });

  it("lists a site whose stats fail as having no SoC", async () => {
    const { structured } = await callOk(
      "vrm_fleet_soc_overview",
      {},
      (fake) => {
        withFleet(fake, mockFleet(2, NOW_S));
        fake.on("GET", SEARCH, FORBIDDEN);
        fake.on("GET", STATS, (request) =>
          siteOf(request.path) === 100_001
            ? { status: 404, json: { success: false, errors: "x" } }
            : statsReply(request)
        );
      },
      { at: NOW }
    );
    expect(structured.data.sites.map((site: { socPercent: number | null }) => site.socPercent)).toEqual([65, null]);
    expect(structured.data.coverage).toMatchObject({ sitesFailed: 1, status: "complete" });
  });

  it("passes other search failures through", async () => {
    const result = await call(
      "vrm_fleet_soc_overview",
      {},
      (fake) => {
        withFleet(fake, mockFleet(2, NOW_S));
        fake.on("GET", SEARCH, { status: 401, json: { success: false, errors: "Invalid token" } });
      },
      { at: NOW }
    );
    expect(result.structured.error.code).toBe("auth");
  });

  it("is opt-in: not listed by default", async () => {
    const result = await call("vrm_get_live_status", { idSite: 1 }, () => undefined, {
      env: { VRM_TOKEN: ENV.VRM_TOKEN }
    });
    const names = (await import("../../test/support/catalog.js")).listTools;
    const defaults = (await names({ VRM_TOKEN: ENV.VRM_TOKEN })).map((tool) => tool.name);
    expect(defaults).not.toContain("vrm_fleet_soc_overview");
    expect(result.tool.name).toBe("vrm_get_live_status");
  });
});
