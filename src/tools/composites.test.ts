/**
 * Composite tools through a real MCP client against the fake VRM: contract tests on demo-live
 * fixtures, the partial-failure policy (a refused source becomes a note or an unknown check; a
 * rejected token, the rate limit and the site allowlist fail the call), staleness, and the
 * site-local energy periods.
 */
import { describe, expect, it } from "vitest";
import { ERROR_CASES } from "../../test/support-c/call-tool.js";
import { ENV, INSTALLATIONS_PATH, ME, call, callOk } from "../../test/support-g/call.js";
import { loadFixture } from "../../test/support/fixtures.js";
import { localIsoIn, wallInZone } from "../../test/support/zone.js";
import { registrationHost } from "../../test/support/host.js";
import { register } from "./composites.js";
import type { FakeReply, FakeVrm } from "../../test/support/fake-vrm.js";

const SITE = 151734;
const VENUS = loadFixture("stats", "venus-show-instance");
const LIVE_FEED = loadFixture("stats", "live-feed-hours");
const BATTERY = loadFixture("widgets", "battery-summary");
const OVERVIEW = loadFixture("installations", "system-overview");
const ALARM_LOG = loadFixture("alarms", "alarm-log");
const ALARM_LOG_EMPTY = loadFixture("alarms", "alarm-log-empty");
const SITES = loadFixture("users", "installations-extended");
const KWH = loadFixture("stats", "kwh-days");

const STATS = `/installations/${SITE}/stats`;
const OVERVIEW_PATH = `/installations/${SITE}/system-overview`;
const WIDGET = `/installations/${SITE}/widgets/BatterySummary`;
const LOG = `/installations/${SITE}/alarm-log`;

/**
 * The demo venus set without show_instance: the instance-0 series and totals of the demo-live
 * capture, which is the system-level set VRM returns when show_instance is not sent.
 */
const venusFlat = (() => {
  const body = VENUS.body as { records: { stats: unknown }[]; totals: { totals: unknown }[] };
  return { success: true, records: body.records[0]?.stats, totals: body.totals[0]?.totals };
})();
/** Last venus bucket starts 2026-12-07T16:25:26Z; ten minutes after it ends. */
const NOW = 1_796_660_726_000 + 25 * 60_000;

function liveScript(fake: FakeVrm, overrides: { stats?: FakeReply; overview?: FakeReply; widget?: FakeReply } = {}) {
  fake.on("GET", STATS, overrides.stats ?? { json: venusFlat });
  fake.on("GET", OVERVIEW_PATH, overrides.overview ?? { json: OVERVIEW.body });
  fake.on("GET", WIDGET, overrides.widget ?? { json: BATTERY.body });
}

const reading = (structured: Record<string, any>, name: string) =>
  (structured.data.readings as { name: string }[]).find((item) => item.name === name);

describe("registration", () => {
  it("registers three composites tools", () => {
    const host = registrationHost();
    register(host);
    expect(host.queued.map((tool) => [tool.name, tool.toolset])).toEqual([
      ["vrm_get_live_status", "composites"],
      ["vrm_site_health_check", "composites"],
      ["vrm_get_energy_summary", "composites"]
    ]);
  });

  it("lists them by default", async () => {
    const { server } = await call("vrm_get_live_status", { idSite: SITE }, liveScript, {
      env: { VRM_TOKEN: ENV.VRM_TOKEN }
    });
    expect(server.fake.requests.length).toBeGreaterThan(0);
  });
});

describe("vrm_get_live_status", () => {
  it("combines venus stats and the battery monitor (contract, demo-live fixtures)", async () => {
    expect([VENUS, BATTERY, OVERVIEW].map((fixture) => fixture.provenance.kind)).toEqual([
      "demo-live",
      "demo-live",
      "demo-live"
    ]);
    const { structured, server } = await callOk("vrm_get_live_status", { idSite: SITE }, liveScript, { at: NOW });
    expect(structured.data).toEqual({
      idSite: SITE,
      readings: [
        { name: "soc", value: 99.8, ageS: 26, stale: false },
        { name: "pv", value: 114, ageS: 600, stale: false },
        { name: "load", value: 106, ageS: 600, stale: false },
        { name: "grid", value: 847, ageS: 600, stale: false },
        // 13.39 V x -1.6 A, discharging.
        { name: "battery", value: -21, ageS: 26, stale: false }
      ],
      stale: false,
      notes: []
    });
    const stats = server.fake.requestsTo(STATS)[0];
    const end = Math.floor(NOW / 1000);
    expect(Object.fromEntries(stats?.query ?? [])).toEqual({
      type: "venus",
      interval: "15mins",
      start: String(end - 7200),
      end: String(end)
    });
    expect(server.fake.requestsTo(WIDGET)[0]?.query.get("instance")).toBe("288");
  });

  it("falls back to DC PV and the stats SoC, and flags what is missing", async () => {
    const { structured } = await callOk(
      "vrm_get_live_status",
      { idSite: SITE },
      (fake) => {
        liveScript(fake, {
          stats: { json: LIVE_FEED.body },
          widget: { status: 403, json: { success: false, errors: "No" } }
        });
      },
      { at: NOW }
    );
    expect(reading(structured, "pv")).toMatchObject({ value: 114, stale: false });
    expect(reading(structured, "soc")).toMatchObject({ value: 99.8, stale: false });
    expect(reading(structured, "load")).toEqual({ name: "load", value: null, ageS: null, stale: true });
    expect(reading(structured, "battery")).toEqual({ name: "battery", value: null, ageS: null, stale: true });
    expect(structured.data.stale).toBe(true);
    expect(structured.data.notes).toEqual(["battery monitor: The token lacks rights on this site (HTTP 403)"]);
  });

  it("marks values older than 30 minutes as stale", async () => {
    const { structured } = await callOk("vrm_get_live_status", { idSite: SITE }, liveScript, {
      at: NOW + 21 * 60_000
    });
    expect(reading(structured, "pv")).toMatchObject({ ageS: 1860, stale: true });
    // The widget states its own age (secondsAgo) at the time of the request.
    expect(reading(structured, "soc")).toMatchObject({ ageS: 26, stale: false });
  });

  it("notes a site without a battery monitor and a refused overview", async () => {
    const noMonitor = {
      success: true,
      records: { devices: [{ name: "Solar Charger", instance: 256 }, { name: "Battery Monitor" }] }
    };
    const first = await callOk(
      "vrm_get_live_status",
      { idSite: SITE },
      (fake) => {
        liveScript(fake, { overview: { json: noMonitor } });
      },
      { at: NOW }
    );
    expect(first.structured.data.notes).toEqual(["battery: no battery monitor in the system overview"]);
    expect(first.server.fake.requestsTo(WIDGET)).toHaveLength(0);
    const second = await callOk(
      "vrm_get_live_status",
      { idSite: SITE },
      (fake) => {
        liveScript(fake, { overview: { status: 404, json: { success: false, errors: "gone" } } });
      },
      { at: NOW }
    );
    expect(second.structured.data.notes).toEqual(["system overview: VRM has no such resource (HTTP 404)"]);
    expect(reading(second.structured, "pv")).toMatchObject({ value: 114 });
  });

  it.each(ERROR_CASES)("VRM $label on the stats source: fails the call or becomes a note", async (errorCase) => {
    const result = await call(
      "vrm_get_live_status",
      { idSite: SITE },
      (fake) => {
        liveScript(fake, { stats: errorCase.reply });
      },
      { at: NOW }
    );
    if (errorCase.code === "auth" || errorCase.code === "rate_limited") {
      expect(result.isError).toBe(true);
      expect(result.structured.error.code).toBe(errorCase.code);
      if (errorCase.retryAfterSeconds !== undefined) {
        expect(result.structured.error.retryAfterSeconds).toBe(errorCase.retryAfterSeconds);
      }
    } else {
      expect(result.isError).toBe(false);
      expect(result.structured.data.notes[0]).toMatch(/^stats: /);
      expect(reading(result.structured, "soc")).toMatchObject({ value: 99.8 });
      expect(reading(result.structured, "pv")).toMatchObject({ value: null, stale: true });
    }
  });

  it("fails with the most actionable error when every source fails, and keeps a partial answer", async () => {
    const down = { status: 500, json: { success: false, errors: "boom" } };
    const all = await call("vrm_get_live_status", { idSite: SITE }, (fake) => {
      liveScript(fake, { stats: { status: 404, json: { success: false } }, overview: down });
    });
    expect(all.isError).toBe(true);
    // not_found is not retryable; the 500 is, so the 500 wins and the hint says to call again.
    expect(all.structured.error).toMatchObject({
      code: "upstream_unavailable",
      httpStatus: 500,
      retryable: true,
      hint: "Every VRM source of vrm_get_live_status failed. Call vrm_get_live_status again in a minute."
    });
    const partial = await callOk("vrm_get_live_status", { idSite: SITE }, (fake) => {
      liveScript(fake, { stats: down });
    });
    expect(partial.structured.data.notes).toEqual(["stats: VRM is unavailable"]);
  });

  it("refuses a site outside VRM_ALLOWED_SITES before any request", async () => {
    const result = await call("vrm_get_live_status", { idSite: SITE }, liveScript, {
      env: { ...ENV, VRM_ALLOWED_SITES: "999" }
    });
    expect(result.structured.error.code).toBe("site_not_allowed");
    expect(result.server.fake.requests).toHaveLength(0);
  });
});

describe("vrm_site_health_check", () => {
  const LAST_SEEN = 1_796_664_352_000;
  function healthScript(fake: FakeVrm, overrides: { log?: FakeReply; overview?: FakeReply; sites?: FakeReply } = {}) {
    fake.on("GET", "/users/me", { json: ME.body });
    fake.on("GET", INSTALLATIONS_PATH, overrides.sites ?? { json: SITES.body });
    fake.on("GET", LOG, overrides.log ?? { json: ALARM_LOG.body });
    fake.on("GET", OVERVIEW_PATH, overrides.overview ?? { json: OVERVIEW.body });
  }

  it("reports a healthy demo site (contract, demo-live fixtures)", async () => {
    const { structured, server } = await callOk("vrm_site_health_check", { idSite: SITE }, healthScript, {
      at: LAST_SEEN + 10 * 60_000
    });
    expect(structured.data).toEqual({
      idSite: SITE,
      verdict: "ok",
      checks: [
        { check: "connection", status: "ok", detail: "last data 10 min ago" },
        { check: "alarms", status: "ok", detail: "no active alarms" },
        { check: "devices", status: "ok", detail: "9 devices reporting" }
      ],
      activeAlarms: [],
      firmware: [
        "Cerbo GX: v3.86",
        "MultiPlus 12/3000/120-50: 2600482",
        "SmartShunt 500A: v3.11",
        "SmartSolar Charger MPPT 100/50: v1.57",
        "DC system: v4.08"
      ]
    });
    expect(Object.fromEntries(server.fake.requestsTo(INSTALLATIONS_PATH)[0]?.query ?? [])).toEqual({
      extended: "1",
      idSite: String(SITE)
    });
    expect(Object.fromEntries(server.fake.requestsTo(LOG)[0]?.query ?? [])).toEqual({ page: "1", count: "20" });
  });

  it("warns about a late site, active alarms and a silent device; fails an offline site", async () => {
    const alarms = {
      success: true,
      records: [
        {
          idAlarm: 7,
          started: 1_796_600_000,
          cleared: null,
          isActive: 1,
          description: "Low battery",
          device: "Battery Monitor"
        },
        {
          idAlarm: 8,
          started: 1_796_600_100,
          cleared: null,
          isActive: 1,
          description: null,
          nameEnum: "Overload",
          device: null
        },
        { idAlarm: 9, started: 1_796_500_000, cleared: 1_796_500_100, isActive: 0, description: "Old" }
      ],
      num_records: 3
    };
    const overview = structuredClone(OVERVIEW.body) as { records: { devices: { lastConnection: number }[] } };
    (overview.records.devices[3] as { lastConnection: number }).lastConnection = 1_796_664_352 - 7200;
    const late = await callOk(
      "vrm_site_health_check",
      { idSite: SITE },
      (fake) => {
        healthScript(fake, { log: { json: alarms }, overview: { json: overview } });
      },
      { at: LAST_SEEN + 3 * 3_600_000 }
    );
    expect(late.structured.data.verdict).toBe("warn");
    expect(late.structured.data.checks).toEqual([
      { check: "connection", status: "warn", detail: "late: last data 3 h ago" },
      { check: "alarms", status: "warn", detail: "2 active alarms" },
      { check: "devices", status: "warn", detail: "not reporting: SmartSolar Charger MPPT 100/50" }
    ]);
    expect(late.structured.data.activeAlarms).toEqual(["Low battery (Battery Monitor)", "Overload"]);
    const offline = await callOk("vrm_site_health_check", { idSite: SITE }, healthScript, {
      at: LAST_SEEN + 3 * 86_400_000
    });
    expect(offline.structured.data.verdict).toBe("fail");
    expect(offline.structured.data.checks[0]).toEqual({
      check: "connection",
      status: "fail",
      detail: "offline: last data 3 days ago"
    });
  });

  it("turns a refused source into an unknown check and keeps the rest", async () => {
    const { structured } = await callOk(
      "vrm_site_health_check",
      { idSite: SITE },
      (fake) => {
        healthScript(fake, {
          log: { status: 403, json: { success: false, errors: "No" } },
          overview: { status: 502, body: "<html>bad gateway</html>" }
        });
      },
      { at: LAST_SEEN }
    );
    expect(structured.data.verdict).toBe("unknown");
    expect(structured.data.checks).toEqual([
      { check: "connection", status: "ok", detail: "last data 0 min ago" },
      { check: "alarms", status: "unknown", detail: "alarm log: The token lacks rights on this site (HTTP 403)" },
      { check: "devices", status: "unknown", detail: expect.stringMatching(/^system overview: /) }
    ]);
    expect(structured.data.firmware).toEqual([]);
  });

  it("treats an empty alarm history as no alarms, and a site missing from the list as unknown", async () => {
    const { structured } = await callOk(
      "vrm_site_health_check",
      { idSite: SITE },
      (fake) => {
        healthScript(fake, { log: { json: ALARM_LOG_EMPTY.body }, sites: { json: { success: true, records: [] } } });
      },
      { at: LAST_SEEN }
    );
    expect(structured.data.checks.slice(0, 2)).toEqual([
      { check: "connection", status: "unknown", detail: "VRM has no last-seen time" },
      { check: "alarms", status: "ok", detail: "no active alarms" }
    ]);
  });

  it("fails with a retryable error naming the tool when every source fails, not an all-unknown success", async () => {
    const down = { status: 503, json: { success: false, errors: "maintenance" } };
    const result = await call("vrm_site_health_check", { idSite: SITE }, (fake) => {
      healthScript(fake, { sites: down, log: down, overview: down });
    });
    expect(result.isError).toBe(true);
    // Retries of three failing sources can open the circuit breaker first; either way the call
    // fails as upstream_unavailable, retryable, with a hint that names the tool to call again.
    expect(result.structured.error).toMatchObject({
      code: "upstream_unavailable",
      message: "VRM is unavailable",
      retryable: true,
      hint: expect.stringMatching(
        /^Every VRM source of vrm_site_health_check failed\. Call vrm_site_health_check again (in a minute|after \d+ s)\.$/
      )
    });
  });

  it("keeps the degraded answer when one source still answers", async () => {
    const down = { status: 503, json: { success: false, errors: "maintenance" } };
    const { structured } = await callOk(
      "vrm_site_health_check",
      { idSite: SITE },
      (fake) => {
        healthScript(fake, { log: down, overview: down });
      },
      { at: LAST_SEEN }
    );
    expect(structured.data.checks.map((check: { status: string }) => check.status)).toEqual([
      "ok",
      "unknown",
      "unknown"
    ]);
  });

  it("fails the whole call on a rejected token", async () => {
    const result = await call("vrm_site_health_check", { idSite: SITE }, (fake) => {
      healthScript(fake, { log: { status: 401, json: { success: false, errors: "Invalid token" } } });
    });
    expect(result.structured.error.code).toBe("auth");
  });
});

describe("vrm_get_energy_summary", () => {
  const STATS_KWH = (fake: FakeVrm, reply: FakeReply = { json: KWH.body }, sites: unknown = SITES.body) => {
    fake.on("GET", "/users/me", { json: ME.body });
    fake.on("GET", INSTALLATIONS_PATH, { json: sites });
    fake.on("GET", STATS, reply);
  };
  // Preset arithmetic runs in Amsterdam, UTC+1 in December under every tzdata release, so local
  // midnight is 23:00Z the day before and a UTC fallback could not pass.
  const IN_AMSTERDAM = (fake: FakeVrm) => {
    const body = SITES.body as { records: Record<string, unknown>[] };
    const records = body.records.map((record) => ({ ...record, timezone: "Europe/Amsterdam" }));
    STATS_KWH(fake, undefined, { ...body, records });
  };
  // A Wednesday.
  const WEDNESDAY = Date.UTC(2026, 11, 9, 15);
  const HOUR = 3_600_000;
  const CASABLANCA = "Africa/Casablanca";

  it("totals the demo site's kWh flows for today in its zone (contract, demo-live)", async () => {
    const { structured, server } = await callOk("vrm_get_energy_summary", { idSite: SITE }, STATS_KWH, {
      at: WEDNESDAY
    });
    expect(structured.data).toEqual({
      idSite: SITE,
      preset: "today",
      start: localIsoIn(CASABLANCA, wallInZone(CASABLANCA, 2026, 12, 9)),
      end: localIsoIn(CASABLANCA, WEDNESDAY),
      timeZone: CASABLANCA,
      totals: [
        { name: "consumption", kWh: 0.018 },
        { name: "gridImport", kWh: 0.018 },
        { name: "allFlows", kWh: 0.018 }
      ],
      // VRM's own sum ("kwh") is a total, not a flow.
      flows: [{ code: "Gc", kWh: 0.018 }]
    });
    expect(Object.fromEntries(server.fake.requestsTo(STATS)[0]?.query ?? [])).toEqual({
      type: "kwh",
      interval: "days",
      start: String(wallInZone(CASABLANCA, 2026, 12, 9) / 1000),
      end: String(WEDNESDAY / 1000)
    });
  });

  it.each([
    ["today", Date.UTC(2026, 11, 9) - HOUR, WEDNESDAY],
    ["yesterday", Date.UTC(2026, 11, 8) - HOUR, Date.UTC(2026, 11, 9) - HOUR],
    ["thisWeek", Date.UTC(2026, 11, 7) - HOUR, WEDNESDAY],
    ["thisMonth", Date.UTC(2026, 11, 1) - HOUR, WEDNESDAY],
    ["last30d", Date.UTC(2026, 10, 10) - HOUR, WEDNESDAY]
  ])("resolves %s in the site's zone", async (preset, startMs, endMs) => {
    const { server, structured } = await callOk("vrm_get_energy_summary", { idSite: SITE, preset }, IN_AMSTERDAM, {
      at: WEDNESDAY
    });
    const query = server.fake.requestsTo(STATS)[0]?.query;
    expect([query?.get("start"), query?.get("end")]).toEqual([String(startMs / 1000), String(endMs / 1000)]);
    expect(structured.data.preset).toBe(preset);
  });

  it("rejects an unknown preset at the input schema", async () => {
    const result = await call("vrm_get_energy_summary", { idSite: SITE, preset: "lastYear" }, STATS_KWH);
    expect(result.isError).toBe(true);
    expect(result.server.fake.requests).toHaveLength(0);
  });

  it.each(ERROR_CASES)("maps VRM $label on the stats request to $code", async (errorCase) => {
    const result = await call("vrm_get_energy_summary", { idSite: SITE }, (fake) => {
      STATS_KWH(fake, errorCase.reply);
    });
    expect(result.isError).toBe(true);
    expect(result.structured.error.code).toBe(errorCase.code);
  });
});
