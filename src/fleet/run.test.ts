/**
 * Unit tests of the fleet runs' building blocks with a stub VrmClient (the end-to-end paths, on
 * mock fleets of 10 to 5,000 sites, are in src/tools/fleet-tools.test.ts).
 */
import { describe, expect, it } from "vitest";
import { VrmError } from "../vrm/errors.js";
import { MAX_ALARM_TEXTS, activeAlarmTexts } from "../dto/composites.js";
import { BULK_PAGE, bulkSoc, fleetAlarmSummary, fleetSocOverview, siteSoc, startBudget } from "./run.js";
import type { VrmClient, VrmRequest } from "../vrm/http.js";

const NOW = Date.UTC(2026, 11, 7, 12);

/** A VrmClient that answers getJson with `reply(request)`, parsed by the caller's schema. */
function stub(reply: (request: VrmRequest) => unknown): VrmClient & { seen: VrmRequest[] } {
  const seen: VrmRequest[] = [];
  return {
    demo: false,
    seen,
    request: () => Promise.reject(new Error("unused")),
    getJson: (request, schema) => {
      seen.push(request);
      const body = reply(request);
      if (body instanceof Error) return Promise.reject(body);
      return Promise.resolve({
        route: request.route,
        status: 200,
        contentType: "application/json",
        data: schema.parse(body),
        asOf: NOW,
        cached: false,
        stale: false,
        bytes: 0
      });
    }
  };
}

const context = (vrm: VrmClient, now: () => number = () => NOW) => ({
  vrm,
  signal: undefined,
  now,
  headroom: () => Promise.resolve(null)
});
const budget = (vrm: VrmClient, seconds = 45) => startBudget(context(vrm), seconds);

describe("activeAlarmTexts", () => {
  it("keeps active events only, at most five, naming the device when known", () => {
    const record = (idAlarm: number, extra: Record<string, unknown>) => ({
      idAlarm,
      started: NOW / 1000 - 60,
      ...extra
    });
    const texts = activeAlarmTexts(
      [
        record(1, { isActive: 1, description: "Low SoC", device: "Battery" }),
        record(2, { isActive: 0, cleared: NOW / 1000, description: "Old" }),
        record(3, { isActive: 1, nameEnum: "Overload" }),
        record(4, { isActive: 1 }),
        ...[5, 6, 7].map((id) => record(id, { cleared: null, description: `A${id}` }))
      ],
      NOW
    );
    expect(texts).toEqual(["Low SoC (Battery)", "Overload", "alarm 4", "A5", "A6"]);
    expect(texts).toHaveLength(MAX_ALARM_TEXTS);
  });
});

describe("siteSoc", () => {
  it("returns the last bs point of the window", async () => {
    const vrm = stub(() => ({
      success: true,
      records: {
        bs: [
          [NOW - 1_800_000, 40],
          [NOW - 900_000, 41.5],
          [NOW, null]
        ]
      }
    }));
    expect(await siteSoc(vrm, 7, NOW, new AbortController().signal)).toEqual({ socPercent: 41.5, atMs: NOW - 900_000 });
    expect(vrm.seen[0]).toMatchObject({
      route: "installations.stats",
      params: { idSite: 7 },
      query: {
        type: "custom",
        interval: "15mins",
        start: NOW / 1000 - 7200,
        end: NOW / 1000,
        "attributeCodes[]": ["bs"]
      }
    });
  });

  it("has no SoC when VRM sends none, false, or a per-instance shape", async () => {
    for (const records of [{ bs: false }, {}, { bs: [] }, [{ instance: 0, stats: { bs: [[NOW, 50]] } }]]) {
      expect(
        await siteSoc(
          stub(() => ({ success: true, records })),
          7,
          NOW,
          new AbortController().signal
        )
      ).toEqual({
        socPercent: null,
        atMs: null
      });
    }
  });
});

describe("bulkSoc", () => {
  const page = (ids: readonly number[]) => ({
    success: true,
    records: ids.map((idSite) => ({ idSite, value_bs: 50, lastTimestamp: NOW / 1000 })),
    attributes: []
  });

  it("pages until a short page and keys readings by site", async () => {
    const full = Array.from({ length: BULK_PAGE }, (_, index) => index + 1);
    const vrm = stub((request) => (request.query?.page === 1 ? page(full) : page([5001, 5002])));
    const bulk = await bulkSoc(context(vrm), budget(vrm));
    expect(bulk).toMatchObject({ pages: 2, complete: true });
    expect(bulk?.readings.size).toBe(BULK_PAGE + 2);
    expect(bulk?.readings.get(5002)).toEqual({ socPercent: 50, atMs: NOW });
    expect(vrm.seen.map((request) => request.query)).toEqual([
      { query: "bs>=0", page: 1, count: BULK_PAGE },
      { query: "bs>=0", page: 2, count: BULK_PAGE }
    ]);
  });

  it("stops after maxPages and says it did not finish", async () => {
    const full = Array.from({ length: BULK_PAGE }, (_, index) => index + 1);
    const vrm = stub(() => page(full));
    const bulk = await bulkSoc(context(vrm), budget(vrm), 1);
    expect(bulk).toMatchObject({ pages: 1, complete: false });
    expect(vrm.seen).toHaveLength(1);
  });

  it("is undefined without admin rights and rethrows anything else", async () => {
    const forbidden = stub(() => new VrmError("forbidden"));
    expect(await bulkSoc(context(forbidden), budget(forbidden))).toBeUndefined();
    const timeout = new VrmError("timeout");
    const timingOut = stub(() => timeout);
    await expect(bulkSoc(context(timingOut), budget(timingOut))).rejects.toBe(timeout);
    const bug = new Error("bug");
    const buggy = stub(() => bug);
    await expect(bulkSoc(context(buggy), budget(buggy))).rejects.toBe(bug);
  });
});

describe("fleet time budget (regression WS3 F4)", () => {
  const full = Array.from({ length: BULK_PAGE }, (_, index) => index + 1);
  const page = (ids: readonly number[]) => ({
    success: true,
    records: ids.map((idSite) => ({ idSite, value_bs: 50, lastTimestamp: NOW / 1000 })),
    attributes: []
  });

  it("checks the deadline set at tool entry between bulk pages", async () => {
    let now = NOW;
    const vrm = stub(() => {
      now += 15_000;
      return page(full);
    });
    const ctx = context(vrm, () => now);
    const error = await bulkSoc(ctx, startBudget(ctx, 45)).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: "timeout",
      what: "The fleet run used its time budget before the per-site pass",
      why: "maxSeconds (45 s) ran out while reading the site list or the bulk search",
      hint: "Call again with a larger maxSeconds; the site list is cached for 2 minutes."
    });
    // 3 pages took exactly the 45 s budget; no fourth page was asked for.
    expect(vrm.seen).toHaveLength(3);
  });

  it("passes a signal that fires at the budget into every pre-pass request", async () => {
    const seen: (AbortSignal | undefined)[] = [];
    const hanging: VrmClient = {
      demo: false,
      request: () => Promise.reject(new Error("unused")),
      getJson: (request) => {
        seen.push(request.signal);
        return new Promise((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => {
            reject(request.signal?.reason as Error);
          });
        });
      }
    };
    const ctx = context(hanging);
    const error = await fleetSocOverview(ctx, {
      limit: 10,
      maxSeconds: 0.05,
      concurrency: 4,
      dryRun: false,
      lowSocPercent: 20
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: "timeout",
      why: "maxSeconds (0.05 s) ran out while reading the site list or the bulk search"
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.aborted).toBe(true);
  });

  it("reports the budget, not the caller, when only the budget ran out", async () => {
    const controller = new AbortController();
    const vrm: VrmClient = {
      demo: false,
      request: () => Promise.reject(new Error("unused")),
      getJson: (request) =>
        new Promise((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => {
            reject(request.signal?.reason as Error);
          });
        })
    };
    const ctx = { ...context(vrm), signal: controller.signal };
    await expect(
      fleetSocOverview(ctx, { limit: 10, maxSeconds: 0.02, concurrency: 4, dryRun: false, lowSocPercent: 20 })
    ).rejects.toMatchObject({ code: "timeout", what: "The fleet run used its time budget before the per-site pass" });
  });

  it("passes the caller's reason through when the caller gave up as the budget ran out", async () => {
    const controller = new AbortController();
    const cancelled = new Error("client cancelled");
    const vrm: VrmClient = {
      demo: false,
      request: () => Promise.reject(new Error("unused")),
      getJson: (request) =>
        new Promise((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => {
            controller.abort(cancelled);
            reject(cancelled);
          });
        })
    };
    const ctx = { ...context(vrm), signal: controller.signal };
    await expect(
      fleetSocOverview(ctx, { limit: 10, maxSeconds: 0.02, concurrency: 4, dryRun: false, lowSocPercent: 20 })
    ).rejects.toBe(cancelled);
  });

  it("passes a caller's cancellation through unchanged", async () => {
    const controller = new AbortController();
    const cancelled = new Error("client cancelled");
    const vrm: VrmClient = {
      demo: false,
      request: () => Promise.reject(new Error("unused")),
      getJson: (request) =>
        new Promise((_resolve, reject) => {
          request.signal?.addEventListener("abort", () => {
            reject(request.signal?.reason as Error);
          });
          controller.abort(cancelled);
        })
    };
    const ctx = { ...context(vrm), signal: controller.signal };
    await expect(
      fleetSocOverview(ctx, { limit: 10, maxSeconds: 45, concurrency: 4, dryRun: false, lowSocPercent: 20 })
    ).rejects.toBe(cancelled);
  });
});

/**
 * A fleet whose records, alarm logs and bulk search can change between calls. Each alarm-log read
 * advances the clock by `stepMs`, so a small maxSeconds cuts a pass after a known number of reads.
 */
function mutableFleet(count: number, stepMs = 0) {
  const state = {
    now: NOW,
    records: Array.from({ length: count }, (_, index) => ({
      idSite: 1001 + index,
      name: `s${index + 1}`,
      timezone: "UTC",
      num_alarms: index + 1,
      last_timestamp: NOW / 1000 - 60
    })) as Record<string, unknown>[],
    /** Sites the bulk search returns; null when VRM refuses it (no admin rights). */
    bulk: [] as number[] | null,
    alarmReads: [] as number[],
    statsReads: [] as number[]
  };
  const vrm = stub((request) => {
    if (request.route === "users.me") return { success: true, user: { id: 7, name: "x" } };
    if (request.route === "users.installations") return { success: true, records: state.records };
    const idSite = Number(request.params?.idSite);
    if (request.route === "installations.alarmLog") {
      state.alarmReads.push(idSite);
      state.now += stepMs;
      const event = { idAlarm: idSite, started: NOW / 1000 - 60, isActive: 1, description: `A${idSite}` };
      return { success: true, records: [event], num_records: 1 };
    }
    if (request.route === "installationDataAttributes.search") {
      if (state.bulk === null) return new VrmError("forbidden");
      const records = state.bulk.map((id) => ({ idSite: id, value_bs: 50, lastTimestamp: NOW / 1000 }));
      return { success: true, records, attributes: [] };
    }
    state.statsReads.push(idSite);
    state.now += stepMs;
    return { success: true, records: { bs: [[NOW - 900_000, 40]] } };
  });
  return { state, vrm, ctx: context(vrm, () => state.now) };
}

const pass = { concurrency: 1, dryRun: false };

describe("fleet alarm details pass (regression WS2 F1, WS3 F1)", () => {
  it("reads only the listed sites, and leaves alarms out, never [], for a site it did not read", async () => {
    const { state, ctx } = mutableFleet(12, 2000);
    const out = await fleetAlarmSummary(ctx, { ...pass, details: true, limit: 3, maxSeconds: 5 });
    // 12, 11 and 10 alarms are listed; the 5 s budget allowed 3 reads of 2 s, so all were read.
    expect(state.alarmReads.toSorted()).toEqual([1010, 1011, 1012]);
    expect(out.sites.map((site) => [site.idSite, site.alarms])).toEqual([
      [1012, ["A1012"]],
      [1011, ["A1011"]],
      [1010, ["A1010"]]
    ]);
    expect(out.coverage).toMatchObject({ sitesTotal: 3, sitesDone: 3, status: "complete", nextCursor: null });
    // Without details nothing is read, so no site has the field.
    const plain = await fleetAlarmSummary(ctx, { ...pass, details: false, limit: 2, maxSeconds: 5 });
    expect(plain.sites.map((site) => "alarms" in site)).toEqual([false, false]);
  });

  it("marks listed sites cut by the budget as not read, and reads them on the next page", async () => {
    const { state, ctx } = mutableFleet(12, 2000);
    const first = await fleetAlarmSummary(ctx, { ...pass, details: true, limit: 3, maxSeconds: 3 });
    expect(state.alarmReads).toHaveLength(2);
    const unread = first.sites.filter((site) => site.alarms === undefined).map((site) => site.idSite);
    expect(unread).toHaveLength(1);
    expect(first.coverage).toMatchObject({ sitesTotal: 3, sitesDone: 2, status: "time" });
    const second = await fleetAlarmSummary(ctx, {
      ...pass,
      details: true,
      limit: 3,
      maxSeconds: 30,
      cursor: first.coverage.nextCursor as string
    });
    expect(state.alarmReads.slice(2)).toEqual(unread);
    expect(second.coverage).toMatchObject({ sitesTotal: 3, sitesDone: 3, status: "complete" });
  });

  it("resumes after the alarm set changed between pages", async () => {
    const { state, ctx } = mutableFleet(12, 2000);
    // Only 1009 to 1012 have alarms; limit 5 lists all of them.
    state.records = state.records.map((record) => ({ ...record, num_alarms: Number(record.idSite) >= 1009 ? 1 : 0 }));
    const first = await fleetAlarmSummary(ctx, { ...pass, details: true, limit: 5, maxSeconds: 3 });
    expect(state.alarmReads).toEqual([1009, 1010]);
    const cursor = first.coverage.nextCursor as string;
    expect(cursor).toMatch(/^v1:alarms:/);
    // 1001 gains alarms: it joins the listed sites below the cursor (the pass walks idSite order).
    // 1012 clears: it leaves the pass above the cursor and is skipped.
    state.records = state.records.map((record) => {
      if (record.idSite === 1001) return { ...record, num_alarms: 3 };
      if (record.idSite === 1012) return { ...record, num_alarms: 0 };
      return record;
    });
    const second = await fleetAlarmSummary(ctx, { ...pass, details: true, limit: 5, maxSeconds: 30, cursor });
    expect(second.sites.map((site) => site.idSite)).toEqual([1001, 1009, 1010, 1011]);
    expect(state.alarmReads.slice(2)).toEqual([1011]);
    // 1001 was never read: it has no alarms field and the pass reports it as not covered.
    expect(second.sites[0]).not.toHaveProperty("alarms");
    expect(second.coverage).toMatchObject({ sitesTotal: 4, sitesDone: 3, status: "complete", nextCursor: null });
  });

  it("still refuses a cursor once a site is added to the installation list", async () => {
    const { state, ctx } = mutableFleet(6, 2000);
    const first = await fleetAlarmSummary(ctx, { ...pass, details: true, limit: 4, maxSeconds: 3 });
    state.records = [...state.records, { idSite: 2000, name: "new", timezone: "UTC" }];
    const error = await fleetAlarmSummary(ctx, {
      ...pass,
      details: true,
      limit: 4,
      maxSeconds: 30,
      cursor: first.coverage.nextCursor as string
    }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "bad_request", why: "the list of sites changed since it was issued" });
  });
});

describe("fleet SoC pass (regression WS3 F2, WS2 F6)", () => {
  it("counts bulk and per-site sites in fleet-wide coverage", async () => {
    const { state, ctx } = mutableFleet(5);
    state.bulk = [1001, 1002, 1003, 1004, 1005];
    const all = await fleetSocOverview(ctx, { ...pass, lowSocPercent: 20, limit: 50, maxSeconds: 30 });
    expect(all.coverage).toEqual({
      sitesTotal: 5,
      sitesDone: 5,
      sitesFailed: 0,
      status: "complete",
      nextCursor: null
    });
    state.bulk = [1001, 1002];
    const some = await fleetSocOverview(ctx, { ...pass, lowSocPercent: 20, limit: 50, maxSeconds: 30 });
    expect(state.statsReads).toEqual([1003, 1004, 1005]);
    expect(some.coverage).toMatchObject({ sitesTotal: 5, sitesDone: 5, status: "complete" });
    expect(some.withSoc).toBe(5);
  });

  it("resumes after the bulk search started covering a site between pages", async () => {
    const { state, ctx } = mutableFleet(8, 2000);
    state.bulk = [1001];
    const first = await fleetSocOverview(ctx, { ...pass, lowSocPercent: 20, limit: 50, maxSeconds: 3 });
    expect(state.statsReads).toEqual([1002, 1003]);
    expect(first.coverage).toMatchObject({ sitesTotal: 8, sitesDone: 3, status: "time" });
    // 1005 is now in the bulk search, so it leaves the per-site pass.
    state.bulk = [1001, 1005];
    const second = await fleetSocOverview(ctx, {
      ...pass,
      lowSocPercent: 20,
      limit: 50,
      maxSeconds: 30,
      cursor: first.coverage.nextCursor as string
    });
    expect(state.statsReads.slice(2)).toEqual([1004, 1006, 1007, 1008]);
    // Resumed pages carry only their own per-site readings.
    expect(second.sites.map((site) => site.idSite)).toEqual([1004, 1006, 1007, 1008]);
    expect(second.coverage).toMatchObject({ sitesTotal: 8, sitesDone: 8, status: "complete", nextCursor: null });
  });

  it("resumes after admin rights for the bulk search were lost between pages", async () => {
    const { state, ctx } = mutableFleet(5, 2000);
    state.bulk = [1001, 1002, 1003];
    const first = await fleetSocOverview(ctx, { ...pass, lowSocPercent: 20, limit: 50, maxSeconds: 1 });
    // 1004 was read; 1005 was cut by the budget.
    expect(first.coverage).toMatchObject({ sitesTotal: 5, sitesDone: 4, status: "time" });
    state.bulk = null;
    const second = await fleetSocOverview(ctx, {
      ...pass,
      lowSocPercent: 20,
      limit: 50,
      maxSeconds: 30,
      cursor: first.coverage.nextCursor as string
    });
    // The three bulk sites joined the per-site pass below the cursor: not read, not covered.
    expect(state.statsReads).toEqual([1004, 1005]);
    expect(second.coverage).toMatchObject({ sitesTotal: 5, sitesDone: 2, status: "complete", nextCursor: null });
  });
});
