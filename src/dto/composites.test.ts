import { describe, expect, it } from "vitest";
import { VrmError } from "../vrm/errors.js";
import {
  DEVICE_SILENT_MS,
  KWH_TOTALS,
  LATE_AFTER_MS,
  LIVE_BUCKET_MS,
  OFFLINE_AFTER_MS,
  STALE_AFTER_S,
  alarmsCheck,
  batteryMonitorInstance,
  batterySample,
  connectionCheck,
  devicesCheck,
  energyRange,
  firmwareNotes,
  formatAge,
  isSourceFailure,
  mostActionable,
  readLiveStatus,
  throwIfAllFailed,
  kwhByCode,
  settle,
  toEnergySummaryDto,
  toHealthDto,
  toLiveStatusDto,
  toReading,
  venusSamples,
  worstStatus
} from "./composites.js";
import { loadFixture } from "../../test/support/fixtures.js";
import type { StatsResponse } from "../vrm/endpoints/stats.js";
import type { VrmClient, VrmRequest } from "../vrm/http.js";

const NOW = Date.UTC(2026, 11, 7, 12);
const MIN = 60_000;
const HOUR = 60 * MIN;

describe("partial-failure policy", () => {
  it("lets a composite carry on without a refused or broken source only", () => {
    for (const code of [
      "forbidden",
      "not_found",
      "api_error",
      "invalid_response",
      "upstream_unavailable",
      "timeout"
    ] as const) {
      expect(isSourceFailure(new VrmError(code)), code).toBe(true);
    }
    for (const code of ["auth", "site_not_allowed", "rate_limited"] as const) {
      expect(isSourceFailure(new VrmError(code)), code).toBe(false);
    }
    expect(isSourceFailure(new Error("bug"))).toBe(false);
  });

  it("settles a source into a value or a note, and rethrows the rest", async () => {
    expect(await settle("x", Promise.resolve(1))).toEqual({ ok: true, value: 1 });
    const forbidden = new VrmError("forbidden");
    expect(await settle("alarm log", Promise.reject(forbidden))).toEqual({
      ok: false,
      note: "alarm log: The token lacks rights on this site (HTTP 403)",
      error: forbidden
    });
    const auth = new VrmError("auth");
    await expect(settle("x", Promise.reject(auth))).rejects.toBe(auth);
    const cancelled = new AbortController();
    cancelled.abort();
    const timeout = new VrmError("timeout");
    await expect(settle("x", Promise.reject(timeout), cancelled.signal)).rejects.toBe(timeout);
    await expect(settle("x", Promise.reject(timeout), new AbortController().signal)).resolves.toMatchObject({
      ok: false
    });
  });
});

describe("live status mapping", () => {
  const stats = (records: unknown): StatsResponse => ({ success: true, records }) as StatsResponse;

  it("takes the last point of each series, timed at its bucket end but never after now", () => {
    const samples = venusSamples(
      stats({
        bs: [
          [NOW - 3 * LIVE_BUCKET_MS, 50],
          [NOW - 2 * LIVE_BUCKET_MS, 51, 50, 52]
        ],
        Pdc: [[NOW - 5 * MIN, 300]],
        empty: [],
        none: false,
        broken: [[null, 3]]
      }),
      NOW
    );
    expect(samples).toEqual(
      new Map([
        ["bs", { value: 51, atMs: NOW - LIVE_BUCKET_MS }],
        ["Pdc", { value: 300, atMs: NOW }]
      ])
    );
    expect(venusSamples(stats([{ instance: 0, stats: {} }]), NOW).size).toBe(0);
  });

  it("reads SoC and V x I from the battery widget, ignoring entries it cannot use", () => {
    const data = {
      47: { code: "V", value: "13.39", secondsAgo: 26 },
      49: { code: "I", rawValue: -1.6, secondsAgo: 40 },
      51: { code: "SOC", value: 99.8, secondsAgo: 10 },
      52: { code: "TTG", value: null, secondsAgo: 5 },
      53: { code: "X", value: 1 },
      hasOldData: false,
      secondsAgo: { value: 26 }
    };
    const sample = batterySample(data, NOW);
    expect(sample.soc).toEqual({ value: 99.8, atMs: NOW - 10_000 });
    expect(sample.powerW?.value).toBeCloseTo(-21.424, 6);
    // The older of the two inputs dates the product.
    expect(sample.powerW?.atMs).toBe(NOW - 40_000);
    expect(batterySample({ 47: { code: "V", value: 12, secondsAgo: 1 } }, NOW)).toEqual({
      soc: undefined,
      powerW: undefined
    });
    expect(batterySample({ 49: { code: "I", value: 2, secondsAgo: 1 } }, NOW).powerW).toBeUndefined();
  });

  it("finds the first battery monitor that has an instance", () => {
    expect(
      batteryMonitorInstance([
        { name: "Solar Charger", instance: 1 },
        { name: "Battery Monitor", instance: null },
        { name: "Battery Monitor", instance: 288 },
        { name: "Battery Monitor", instance: 289 }
      ])
    ).toBe(288);
    expect(batteryMonitorInstance([{ name: "battery monitor", instance: 3 }])).toBeUndefined();
  });

  it("rounds per unit and flags stale readings past 30 minutes", () => {
    expect(toReading("soc", { value: 55.55, atMs: NOW }, NOW)).toEqual({
      name: "soc",
      value: 55.6,
      ageS: 0,
      stale: false
    });
    expect(toReading("pv", { value: 1234.5, atMs: NOW - STALE_AFTER_S * 1000 }, NOW)).toEqual({
      name: "pv",
      value: 1235,
      ageS: STALE_AFTER_S,
      stale: false
    });
    expect(toReading("grid", { value: -1, atMs: NOW - STALE_AFTER_S * 1000 - 1000 }, NOW).stale).toBe(true);
    // A clock skew (sample after now) is age 0, not negative.
    expect(toReading("load", { value: 1, atMs: NOW + 5000 }, NOW).ageS).toBe(0);
    expect(toReading("battery", undefined, NOW)).toEqual({ name: "battery", value: null, ageS: null, stale: true });
  });

  it("prefers the widget SoC, falls back per reading and copies notes", () => {
    const dto = toLiveStatusDto(
      1,
      {
        venus: new Map([
          ["bs", { value: 40, atMs: NOW }],
          ["Pdc", { value: 100, atMs: NOW }],
          ["ac_loads", { value: 80, atMs: NOW }],
          ["from_to_grid", { value: 5, atMs: NOW }]
        ]),
        battery: { soc: { value: 41, atMs: NOW }, powerW: undefined },
        notes: ["x"]
      },
      NOW
    );
    expect(dto.readings.map((reading) => [reading.name, reading.value])).toEqual([
      ["soc", 41],
      ["pv", 100],
      ["load", 80],
      ["grid", 5],
      ["battery", null]
    ]);
    expect(dto.stale).toBe(true);
    expect(dto.notes).toEqual(["x"]);
    const venusFirst = toLiveStatusDto(
      1,
      {
        venus: new Map([
          ["solar_yield", { value: 7, atMs: NOW }],
          ["Pdc", { value: 100, atMs: NOW }],
          ["consumption", { value: 9, atMs: NOW }],
          ["bs", { value: 40, atMs: NOW }],
          ["from_to_grid", { value: 1, atMs: NOW }]
        ]),
        battery: { soc: undefined, powerW: { value: 3, atMs: NOW } },
        notes: []
      },
      NOW
    );
    expect(venusFirst.readings.map((reading) => reading.value)).toEqual([40, 7, 9, 1, 3]);
    expect(venusFirst.stale).toBe(false);
  });
});

describe("live status ages (regression WS2 F2)", () => {
  /** A client that answers from fixtures; the widget response is `widgetAgeMs` old (cached). */
  function cachedWidgetClient(widgetAgeMs: number): VrmClient {
    const bodies: Record<string, unknown> = {
      "installations.stats": { success: true, records: {} },
      "installations.systemOverview": loadFixture("installations", "system-overview").body,
      "installations.widget": loadFixture("widgets", "battery-summary").body
    };
    return {
      demo: false,
      request: () => Promise.reject(new Error("unused")),
      getJson: (request: VrmRequest, schema) => {
        const widget = request.route === "installations.widget";
        return Promise.resolve({
          route: request.route,
          status: 200,
          contentType: "application/json",
          data: schema.parse(bodies[request.route]),
          asOf: widget ? NOW - widgetAgeMs : NOW,
          cached: widget,
          stale: widget,
          bytes: 0
        });
      }
    };
  }

  it("ages the battery readings from the widget response's asOf, not from now", async () => {
    const fresh = await readLiveStatus(cachedWidgetClient(0), 151734, NOW);
    const old = await readLiveStatus(cachedWidgetClient(3 * HOUR), 151734, NOW);
    for (const name of ["soc", "battery"] as const) {
      const before = fresh.readings.find((reading) => reading.name === name);
      const after = old.readings.find((reading) => reading.name === name);
      expect(after?.ageS).toBe((before?.ageS ?? 0) + 3 * 3600);
      expect(after?.stale).toBe(true);
    }
    expect(old.stale).toBe(true);
  });
});

describe("health checks", () => {
  it("orders statuses ok < unknown < warn < fail", () => {
    expect(worstStatus([])).toBe("ok");
    expect(worstStatus(["ok", "unknown"])).toBe("unknown");
    expect(worstStatus(["warn", "unknown", "ok"])).toBe("warn");
    expect(worstStatus(["unknown", "fail", "warn"])).toBe("fail");
  });

  it("formats ages in minutes, hours, then days", () => {
    expect(formatAge(0)).toBe("0 min");
    expect(formatAge(HOUR - 1)).toBe("60 min");
    expect(formatAge(HOUR)).toBe("1 h");
    expect(formatAge(48 * HOUR - 1)).toBe("48 h");
    expect(formatAge(48 * HOUR)).toBe("2 days");
  });

  it("grades the connection at 1 hour and 24 hours", () => {
    expect(connectionCheck(null, NOW).status).toBe("unknown");
    expect(connectionCheck(NOW - LATE_AFTER_MS, NOW)).toEqual({
      check: "connection",
      status: "ok",
      detail: "last data 1 h ago"
    });
    expect(connectionCheck(NOW - LATE_AFTER_MS - 1, NOW).status).toBe("warn");
    expect(connectionCheck(NOW - OFFLINE_AFTER_MS, NOW).status).toBe("warn");
    expect(connectionCheck(NOW - OFFLINE_AFTER_MS - 1, NOW).status).toBe("fail");
    expect(connectionCheck(NOW + HOUR, NOW)).toMatchObject({ status: "ok", detail: "last data 0 min ago" });
  });

  it("counts alarms from the log or the installation list, whichever is larger", () => {
    expect(alarmsCheck([], null)).toEqual({ check: "alarms", status: "ok", detail: "no active alarms" });
    expect(alarmsCheck([], 0).status).toBe("ok");
    expect(alarmsCheck(["a"], null).detail).toBe("1 active alarm");
    expect(alarmsCheck(["a"], 3).detail).toBe("3 active alarms");
    expect(alarmsCheck([], 1)).toMatchObject({ status: "warn", detail: "1 active alarm" });
  });

  it("names devices silent for more than an hour before the site's last data", () => {
    const at = (ms: number) => Math.floor(ms / 1000);
    const devices = [
      { name: "Gateway", productName: "Cerbo GX", lastConnection: at(NOW) },
      { name: "Solar Charger", customName: "Roof", lastConnection: at(NOW - DEVICE_SILENT_MS) },
      { name: "Tank", customName: "", productName: "Tank sensor", lastConnection: at(NOW - DEVICE_SILENT_MS - 1000) },
      { name: "DC Meter", lastConnection: at(NOW - 2 * DEVICE_SILENT_MS) },
      { name: "Unknown", lastConnection: false }
    ];
    expect(devicesCheck(devices, NOW)).toEqual({
      check: "devices",
      status: "warn",
      detail: "not reporting: Tank sensor, DC Meter"
    });
    // Without a site last-seen time, the newest device is the reference.
    expect(devicesCheck(devices.slice(1, 2), null)).toMatchObject({ status: "ok", detail: "1 devices reporting" });
    expect(devicesCheck([], null).status).toBe("ok");
    // A device without a usable time is never called silent, even as the only one.
    expect(devicesCheck([{ name: "Unknown", lastConnection: "" }], null)).toMatchObject({ status: "ok" });
  });

  it("lists firmware by the device's custom name, product or role", () => {
    expect(
      firmwareNotes([
        { name: "Gateway", productName: "Cerbo GX", firmwareVersion: "v3.86" },
        { name: "Charger", customName: "Roof", firmwareVersion: "v1" },
        { name: "Meter", firmwareVersion: "2" },
        { name: "Tank", firmwareVersion: "" },
        { name: "Temp", firmwareVersion: null }
      ])
    ).toEqual(["Cerbo GX: v3.86", "Roof: v1", "Meter: 2"]);
  });

  it("builds the verdict from the three sources", () => {
    const dto = toHealthDto(
      5,
      {
        site: { ok: true, value: { idSite: 5, name: "x", last_timestamp: NOW / 1000, num_alarms: 2 } },
        alarms: { ok: true, value: [] },
        devices: { ok: false, note: "system overview: down", error: new VrmError("upstream_unavailable") }
      },
      NOW
    );
    expect(dto).toEqual({
      idSite: 5,
      verdict: "warn",
      checks: [
        { check: "connection", status: "ok", detail: "last data 0 min ago" },
        { check: "alarms", status: "warn", detail: "2 active alarms" },
        { check: "devices", status: "unknown", detail: "system overview: down" }
      ],
      activeAlarms: [],
      firmware: []
    });
    const missing = toHealthDto(
      5,
      {
        site: { ok: false, note: "installation: gone", error: new VrmError("not_found") },
        alarms: { ok: false, note: "a", error: new VrmError("not_found") },
        devices: { ok: true, value: [] }
      },
      NOW
    );
    expect(missing.checks.map((check) => check.status)).toEqual(["unknown", "unknown", "ok"]);
  });
});

describe("energy periods", () => {
  const PARIS = "Europe/Paris";

  it("starts the week on Monday, also when today is Sunday or Monday", () => {
    // Sunday 2026-12-13 10:00 Paris time.
    const sunday = Date.UTC(2026, 11, 13, 9);
    expect(energyRange("thisWeek", PARIS, sunday)).toEqual({ startMs: Date.UTC(2026, 11, 6, 23), endMs: sunday });
    const monday = Date.UTC(2026, 11, 7, 9);
    expect(energyRange("thisWeek", PARIS, monday).startMs).toBe(Date.UTC(2026, 11, 6, 23));
  });

  it("counts last30d as 30 local days including today, across a DST change", () => {
    // 2026-11-10 in Paris is UTC+1; 2026-10-25 the clocks went back.
    const now = Date.UTC(2026, 10, 10, 12);
    expect(energyRange("last30d", PARIS, now)).toEqual({ startMs: Date.UTC(2026, 9, 11, 22), endMs: now });
  });

  it("delegates today, yesterday and thisMonth to the shared presets", () => {
    const now = Date.UTC(2026, 11, 9, 12);
    expect(energyRange("today", "UTC", now)).toEqual({ startMs: Date.UTC(2026, 11, 9), endMs: now });
    expect(energyRange("yesterday", "UTC", now)).toEqual({
      startMs: Date.UTC(2026, 11, 8),
      endMs: Date.UTC(2026, 11, 9)
    });
    expect(energyRange("thisMonth", "UTC", now)).toEqual({ startMs: Date.UTC(2026, 11, 1), endMs: now });
  });
});

describe("energy totals", () => {
  const raw = (records: unknown, totals?: unknown): StatsResponse =>
    ({ success: true, records, ...(totals === undefined ? {} : { totals }) }) as StatsResponse;

  it("prefers VRM's totals and otherwise sums the buckets", () => {
    const kwh = kwhByCode(
      raw(
        {
          Pc: [
            [1, 1],
            [2, 2]
          ],
          Gc: [[1, 0.5]],
          Bc: false,
          Pb: []
        },
        { Pc: 10, Gc: false, Gb: 0, Bg: null }
      )
    );
    expect(kwh).toEqual(
      new Map([
        ["Pc", 10],
        ["Gc", 0.5],
        ["Gb", 0]
      ])
    );
    expect(kwhByCode(raw([{ instance: 0, stats: {} }], [{ instance: 0, totals: {} }])).size).toBe(0);
  });

  it("sums the buckets when VRM sends no totals, or totals per instance", () => {
    const records = {
      Pc: [
        [1, 1],
        [2, 2]
      ]
    };
    expect(kwhByCode(raw(records))).toEqual(new Map([["Pc", 3]]));
    expect(kwhByCode(raw(records, [{ instance: 0, totals: { Pc: 99 } }]))).toEqual(new Map([["Pc", 3]]));
  });

  // Flow figures seen live on 2026-12-08 (P and B codes on demo site 219742, G codes on 374891,
  // last 30 days), combined so all seven codes appear; kwh is their sum, as VRM sends it.
  it("reports VRM's kwh sum as allFlows, apart from the flows, and reconciles the live figures", () => {
    const dto = toEnergySummaryDto(
      raw({}, { Pb: 232.6, Pc: 417.7, Pg: 523.1, Bc: 208, Bg: 7.1, Gc: 4419.7, Gb: 3, kwh: 5811.2 }),
      { idSite: 219742, preset: "last30d", startMs: 0, endMs: 86_400_000, timeZone: "UTC" }
    );
    expect(dto.flows.map((flow) => flow.code)).toEqual(["Pb", "Pc", "Pg", "Bc", "Bg", "Gc", "Gb"]);
    expect(Object.fromEntries(dto.totals.map((total) => [total.name, total.kWh]))).toEqual({
      solar: 1173.4,
      consumption: 5045.4,
      gridImport: 4422.7,
      gridExport: 530.2,
      batteryCharge: 235.6,
      batteryDischarge: 215.1,
      allFlows: 5811.2
    });
    const flowSum = dto.flows.reduce((total, flow) => total + flow.kWh, 0);
    expect(flowSum).toBeCloseTo(5811.2, 6);
    expect(
      toEnergySummaryDto(raw({}, { Pc: 1 }), { idSite: 1, preset: "today", startMs: 0, endMs: 1, timeZone: "UTC" })
        .totals
    ).toEqual([
      { name: "solar", kWh: 1 },
      { name: "consumption", kWh: 1 }
    ]);
  });

  // Release review 2, NEW-2: the tool is exempt from the location guard because a position is
  // never a kWh flow, so a location code in the reply must not be echoed as one.
  it("drops location codes from the flows", () => {
    const dto = toEnergySummaryDto(raw({}, { Pc: 1, lt: 47.123456, LG: 8.654321, gpsspeed: 3 }), {
      idSite: 1,
      preset: "today",
      startMs: 0,
      endMs: 1,
      timeZone: "UTC"
    });
    expect(dto.flows).toEqual([{ code: "Pc", kWh: 1 }]);
    expect(JSON.stringify(dto)).not.toMatch(/47\.1|8\.6/);
  });

  it("adds each total from its flows and leaves out totals without any", () => {
    const dto = toEnergySummaryDto(raw({}, { Pc: 1.0004, Pb: 2, Pg: 0.5, Gc: 3, kwh: 9, toString: 1 }), {
      idSite: 1,
      preset: "today",
      startMs: Date.UTC(2026, 0, 1),
      endMs: Date.UTC(2026, 0, 2),
      timeZone: "UTC"
    });
    expect(dto.totals).toEqual([
      { name: "solar", kWh: 3.5 },
      { name: "consumption", kWh: 4 },
      { name: "gridImport", kWh: 3 },
      { name: "gridExport", kWh: 0.5 },
      { name: "batteryCharge", kWh: 2 },
      { name: "allFlows", kWh: 9 }
    ]);
    expect(dto.flows.map((flow) => flow.code)).not.toContain("kwh");
    expect(dto.flows).toContainEqual({ code: "Pc", kWh: 1 });
    expect(dto.flows).toContainEqual({ code: "toString", kWh: 1 });
    expect([dto.start, dto.end, dto.timeZone]).toEqual([
      "2026-01-01T00:00:00+00:00",
      "2026-01-02T00:00:00+00:00",
      "UTC"
    ]);
    expect(Object.keys(KWH_TOTALS)).toHaveLength(6);
  });
});

describe("all sources failed (lead decision 2026-12-08)", () => {
  const failed = (error: VrmError) => ({ ok: false as const, note: error.what, error });
  const ok = { ok: true as const, value: 1 };

  it("picks auth, then site_not_allowed, then rate_limited, then the first retryable, then the first", () => {
    const notFound = new VrmError("not_found");
    const unavailable = new VrmError("upstream_unavailable", { httpStatus: 502 });
    const timeout = new VrmError("timeout");
    const limited = new VrmError("rate_limited", { retryAfterSeconds: 30, httpStatus: 429 });
    const notAllowed = new VrmError("site_not_allowed");
    const auth = new VrmError("auth", { httpStatus: 401 });
    expect(mostActionable([notFound, unavailable, limited, notAllowed, auth], "vrm_x")).toBe(auth);
    expect(mostActionable([notFound, limited, notAllowed], "vrm_x")).toBe(notAllowed);
    expect(mostActionable([notFound], "vrm_x")).toBe(notFound);
    const rate = mostActionable([unavailable, limited], "vrm_x");
    expect([rate.code, rate.retryable, rate.retryAfterSeconds, rate.httpStatus, rate.hint]).toEqual([
      "rate_limited",
      true,
      30,
      429,
      "Every VRM source of vrm_x failed. Call vrm_x again after 30 s."
    ]);
    const first = mostActionable([notFound, unavailable, timeout], "vrm_x");
    expect([first.code, first.retryable, first.httpStatus, first.what, first.hint]).toEqual([
      "upstream_unavailable",
      true,
      502,
      "VRM is unavailable",
      "Every VRM source of vrm_x failed. Call vrm_x again in a minute."
    ]);
  });

  it("keeps why, route and VRM's own code on the rewritten error", () => {
    const source = new VrmError("timeout", { why: "slow", route: "users.me", vrmErrorCode: "x" });
    const out = mostActionable([source], "vrm_x");
    expect([out.why, out.route, out.vrmErrorCode, out.retryAfterSeconds]).toEqual(["slow", "users.me", "x", undefined]);
  });

  it("throws only when every source failed; a partial failure stays a degraded answer", () => {
    const down = new VrmError("upstream_unavailable");
    expect(() => {
      throwIfAllFailed([ok, failed(down)], "vrm_x");
    }).not.toThrow();
    expect(() => {
      throwIfAllFailed([failed(down), failed(new VrmError("not_found"))], "vrm_x");
    }).toThrow(VrmError);
  });
});
