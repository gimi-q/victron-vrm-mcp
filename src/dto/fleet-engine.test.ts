import { describe, expect, it } from "vitest";
import {
  NO_SOC,
  activeAlarmCount,
  bulkReading,
  completeCoverage,
  fleetTimeZone,
  pendingCoverage,
  runCoverage,
  sitesWithAlarms,
  socOrNull,
  toFleetAlarmSummaryDto,
  toFleetSocDto
} from "./fleet-engine.js";
import type { SiteOutcome } from "../fleet/pool.js";
import type { SocReading } from "./fleet-engine.js";

const site = (idSite: number, extra: Record<string, unknown> = {}) => ({ idSite, name: `S${idSite}`, ...extra });
const encode = (cursor: { next: number; gaps: readonly number[] }) => `c${cursor.next}/${cursor.gaps.join(",")}`;

describe("coverage", () => {
  it("reports a finished pass", () => {
    expect(completeCoverage(7)).toEqual({
      sitesTotal: 7,
      sitesDone: 7,
      sitesFailed: 0,
      status: "complete",
      nextCursor: null
    });
  });

  it("reports a stopped pass with its cursor and this call's failures", () => {
    const outcomes: SiteOutcome<number>[] = [
      { idSite: 1, ok: true, value: 1 },
      { idSite: 2, ok: false, error: { code: "forbidden", message: "x" } }
    ];
    expect(
      runCoverage(
        { outcomes, cursor: { next: 6, gaps: [4], done: 5 }, complete: false, stopReason: "rate_limited" },
        10,
        encode
      )
    ).toEqual({ sitesTotal: 10, sitesDone: 5, sitesFailed: 1, status: "rate_limited", nextCursor: "c6/4" });
    // An incomplete run without a recorded reason stopped on time.
    expect(
      runCoverage(
        { outcomes: [], cursor: { next: 1, gaps: [], done: 1 }, complete: false, stopReason: null },
        2,
        encode
      )
    ).toMatchObject({
      status: "time",
      nextCursor: "c1/"
    });
    expect(
      runCoverage({ outcomes, cursor: { next: 2, gaps: [], done: 2 }, complete: true, stopReason: null }, 2, encode)
    ).toMatchObject({
      status: "complete",
      nextCursor: null,
      sitesDone: 2
    });
    // A site that joined the pass below the cursor was never read: complete, but not covered.
    expect(
      runCoverage({ outcomes: [], cursor: { next: 9, gaps: [], done: 3 }, complete: true, stopReason: null }, 4, encode)
    ).toMatchObject({ status: "complete", sitesTotal: 4, sitesDone: 3 });
  });

  it("reports where a dry run's cursor stands", () => {
    expect(pendingCoverage({ order: [0, 1, 2, 3, 4], done: 0, members: 5 }, undefined)).toEqual({
      sitesTotal: 5,
      sitesDone: 0,
      sitesFailed: 0,
      status: "time",
      nextCursor: null
    });
    expect(pendingCoverage({ order: [1, 4], done: 3, members: 5 }, "abc")).toMatchObject({
      sitesDone: 3,
      nextCursor: "abc"
    });
    // Nothing left to read is complete, even when a site that joined below the cursor is not covered.
    expect(pendingCoverage({ order: [], done: 4, members: 5 }, "abc")).toMatchObject({
      status: "complete",
      sitesDone: 4,
      nextCursor: null
    });
  });
});

describe("fleetTimeZone", () => {
  it("uses the zone all sites share, else UTC", () => {
    const zone = (timezone: string | null | undefined) => ({ timezone });
    expect(fleetTimeZone([zone("Europe/Paris"), zone("Europe/Paris")])).toBe("Europe/Paris");
    expect(fleetTimeZone([zone("Europe/Paris"), zone("Europe/Berlin")])).toBe("UTC");
    expect(fleetTimeZone([zone("Europe/Paris"), zone(null)])).toBe("UTC");
    expect(fleetTimeZone([zone("Mars/Olympus")])).toBe("UTC");
    expect(fleetTimeZone([zone(undefined)])).toBe("UTC");
    expect(fleetTimeZone([])).toBe("UTC");
  });
});

describe("alarm summary", () => {
  it("counts num_alarms, else 1 for the alarm flag", () => {
    expect(activeAlarmCount(site(1, { num_alarms: 3 }))).toBe(3);
    expect(activeAlarmCount(site(1, { num_alarms: 0, alarm: true }))).toBe(1);
    expect(activeAlarmCount(site(1, { alarm: true }))).toBe(1);
    expect(activeAlarmCount(site(1, { num_alarms: 0, alarm: false }))).toBe(0);
    expect(activeAlarmCount(site(1))).toBe(0);
  });

  it("orders alarmed sites by count, then id", () => {
    const records = [site(5, { num_alarms: 1 }), site(2, { num_alarms: 3 }), site(9), site(1, { num_alarms: 1 })];
    expect(sitesWithAlarms(records).map((record) => record.idSite)).toEqual([2, 1, 5]);
  });

  it("joins per-site texts and keeps totals beyond the limit", () => {
    const records = [
      site(1, { num_alarms: 2, last_timestamp: 1_796_000_000 }),
      site(2, { num_alarms: 1 }),
      site(3, { num_alarms: 1 }),
      site(4)
    ];
    const details = new Map<number, SiteOutcome<readonly string[]>>([
      [1, { idSite: 1, ok: true, value: ["Low SoC"] }],
      [2, { idSite: 2, ok: false, error: { code: "forbidden", message: "x" } }]
    ]);
    const dto = toFleetAlarmSummaryDto({ records, details, limit: 2, coverage: completeCoverage(3) });
    expect(dto).toEqual({
      timeZone: "UTC",
      fleetSites: 4,
      sitesWithAlarms: 3,
      activeAlarms: 4,
      sites: [
        { idSite: 1, name: "S1", activeAlarms: 2, lastSeen: "2026-11-30T00:53:20+00:00", alarms: ["Low SoC"] },
        // Failed or not read has no alarms field, never an empty list.
        { idSite: 2, name: "S2", activeAlarms: 1, lastSeen: null }
      ],
      coverage: completeCoverage(3)
    });
    expect(
      toFleetAlarmSummaryDto({
        records,
        details,
        limit: 1,
        coverage: completeCoverage(3),
        estimate: { requests: 3, seconds: 1, calls: "c" }
      }).estimate
    ).toEqual({ requests: 3, seconds: 1, calls: "c" });
  });
});

describe("SoC overview", () => {
  it("accepts only SoC percentages", () => {
    expect([0, 100, 55.5, "42", "4,5"].map(socOrNull)).toEqual([0, 100, 55.5, 42, 4.5]);
    expect([-0.1, 100.1, "", null, undefined, "x", Number.NaN, true].map(socOrNull)).toEqual(
      Array.from({ length: 8 }, () => null)
    );
  });

  it("reads a bulk search record, with no time when there is no SoC", () => {
    expect(bulkReading({ value_bs: "87.5", lastTimestamp: 1_796_000_000 })).toEqual({
      socPercent: 87.5,
      atMs: 1_796_000_000_000
    });
    expect(bulkReading({ value_bs: 50, lastTimestamp: "1796000000" }).atMs).toBe(1_796_000_000_000);
    expect(bulkReading({ value_bs: 50, lastTimestamp: { x: 1 } }).atMs).toBeNull();
    expect(bulkReading({ value_bs: 50 }).atMs).toBeNull();
    expect(bulkReading({ value_bs: null, lastTimestamp: 1_796_000_000 })).toEqual(NO_SOC);
  });

  it("sorts lowest first with no-SoC sites last, and summarises this call", () => {
    const reading = (socPercent: number | null, atMs: number | null = null): SocReading => ({ socPercent, atMs });
    const outcomes: SiteOutcome<SocReading>[] = [
      { idSite: 4, ok: true, value: reading(50.04, 1_796_000_000_000) },
      { idSite: 3, ok: true, value: reading(null) },
      { idSite: 2, ok: false, error: { code: "not_found", message: "x" } },
      { idSite: 1, ok: true, value: reading(10) },
      { idSite: 5, ok: true, value: reading(10) },
      { idSite: 6, ok: true, value: reading(20) }
    ];
    const dto = toFleetSocDto({
      names: new Map([
        [1, "One"],
        [4, "Four"]
      ]),
      timeZone: "Europe/Paris",
      outcomes,
      lowSocPercent: 20,
      limit: 10,
      coverage: completeCoverage(6)
    });
    expect(dto.sites).toEqual([
      { idSite: 1, name: "One", socPercent: 10, at: null },
      { idSite: 5, name: "", socPercent: 10, at: null },
      { idSite: 6, name: "", socPercent: 20, at: null },
      { idSite: 4, name: "Four", socPercent: 50, at: "2026-11-30T01:53:20+01:00" },
      { idSite: 2, name: "", socPercent: null, at: null },
      { idSite: 3, name: "", socPercent: null, at: null }
    ]);
    // 20 is not under 20; the mean is of the 4 values: (50.04 + 10 + 10 + 20) / 4 = 22.51.
    expect(dto).toMatchObject({ withSoc: 4, low: 2, minSocPercent: 10, meanSocPercent: 22.5 });
    expect(dto).not.toHaveProperty("estimate");
  });

  it("caps the list and reports nulls for an empty page", () => {
    const outcomes: SiteOutcome<SocReading>[] = [1, 2, 3].map((idSite) => ({ idSite, ok: true, value: NO_SOC }));
    const dto = toFleetSocDto({
      names: new Map(),
      timeZone: "UTC",
      outcomes,
      lowSocPercent: 20,
      limit: 2,
      coverage: completeCoverage(3),
      estimate: { requests: 3, seconds: 1, calls: "c" }
    });
    expect(dto).toMatchObject({ withSoc: 0, low: 0, minSocPercent: null, meanSocPercent: null });
    expect(dto.sites.map((item) => item.idSite)).toEqual([1, 2]);
    expect(dto.estimate).toEqual({ requests: 3, seconds: 1, calls: "c" });
  });
});
