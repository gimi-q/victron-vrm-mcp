import { fc, test as propTest } from "@fast-check/vitest";
import { describe, expect, it } from "vitest";
import { DEFAULT_CACHE, TtlCache } from "./cache.js";
import type { CacheOptions } from "./cache.js";

const options = (overrides: Partial<CacheOptions> = {}): CacheOptions => ({
  maxEntries: 10,
  staleMs: 1000,
  maxBytes: 1000,
  maxEntryBytes: 1000,
  ...overrides
});

describe("TtlCache", () => {
  it("defaults to 500 entries, 50 MB total, 1 MB per entry and a 6 hour stale window", () => {
    expect(DEFAULT_CACHE).toEqual({
      maxEntries: 500,
      staleMs: 21_600_000,
      maxBytes: 52_428_800,
      maxEntryBytes: 1_048_576
    });
  });

  it("serves fresh entries until the TTL, then only as stale", () => {
    const cache = new TtlCache<string>(options());
    cache.set("k", "v", 100, 50, 10);
    expect(cache.fresh("k", 149)).toEqual({ value: "v", bytes: 10, asOf: 100, expiresAt: 150 });
    expect(cache.fresh("k", 150)).toBeUndefined();
    expect(cache.stale("k", 1149)?.value).toBe("v");
    expect(cache.stale("k", 1150)).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(cache.totalBytes).toBe(0);
  });

  it("evicts the oldest entry beyond maxEntries and refreshes order on set", () => {
    const cache = new TtlCache<number>(options({ maxEntries: 2, staleMs: 0 }));
    cache.set("a", 1, 0, 100, 1);
    cache.set("b", 2, 0, 100, 1);
    cache.set("a", 3, 0, 100, 1);
    cache.set("c", 4, 0, 100, 1);
    expect(cache.fresh("b", 0)).toBeUndefined();
    expect(cache.fresh("a", 0)?.value).toBe(3);
    expect(cache.fresh("c", 0)?.value).toBe(4);
    expect(cache.size).toBe(2);
    expect(cache.totalBytes).toBe(2);
  });

  it("evicts oldest-first until the byte budget holds", () => {
    const cache = new TtlCache<string>(options({ maxBytes: 100, maxEntryBytes: 100 }));
    cache.set("a", "a", 0, 100, 40);
    cache.set("b", "b", 0, 100, 40);
    cache.set("c", "c", 0, 100, 10);
    expect(cache.totalBytes).toBe(90);
    cache.set("d", "d", 0, 100, 50);
    // 140 > 100: the oldest (a, 40) goes, which brings it to exactly 100.
    expect(cache.fresh("a", 0)).toBeUndefined();
    expect(cache.fresh("b", 0)?.value).toBe("b");
    expect(cache.totalBytes).toBe(100);
    cache.set("e", "e", 0, 100, 45);
    // 145 > 100: b (40) goes, 105 is still over, so c (10) goes too: 50 + 45 = 95.
    expect(cache.fresh("b", 0)).toBeUndefined();
    expect(cache.fresh("c", 0)).toBeUndefined();
    expect([cache.fresh("d", 0)?.value, cache.fresh("e", 0)?.value]).toEqual(["d", "e"]);
    expect(cache.totalBytes).toBe(95);
  });

  it("never stores an entry over the per-entry limit and drops the old value for that key", () => {
    const cache = new TtlCache<string>(options({ maxEntryBytes: 100 }));
    cache.set("k", "small", 0, 100, 50);
    cache.set("k", "huge", 0, 100, 101);
    expect(cache.fresh("k", 0)).toBeUndefined();
    expect(cache.stale("k", 0)).toBeUndefined();
    expect(cache.totalBytes).toBe(0);
  });

  it("stores an entry of exactly the per-entry limit and exactly the whole budget", () => {
    const cache = new TtlCache<string>(options({ maxBytes: 100, maxEntryBytes: 100 }));
    cache.set("k", "v", 0, 100, 100);
    expect(cache.fresh("k", 0)?.value).toBe("v");
    expect(cache.totalBytes).toBe(100);
  });

  it("never stores an entry larger than the whole budget", () => {
    const cache = new TtlCache<string>(options({ maxBytes: 10, maxEntryBytes: 100 }));
    cache.set("k", "v", 0, 100, 11);
    expect(cache.size).toBe(0);
  });

  it("keeps one entry per key, so stale copies are bounded", () => {
    const cache = new TtlCache<string>(options());
    cache.set("k", "old", 0, 10, 100);
    cache.set("k", "new", 50, 10, 100);
    expect(cache.size).toBe(1);
    expect(cache.totalBytes).toBe(100);
    expect(cache.stale("k", 70)?.value).toBe("new");
  });

  propTest.prop(
    [
      fc.array(
        fc.oneof(
          fc.record({
            op: fc.constant("set"),
            key: fc.constantFrom("a", "b", "c", "d", "e"),
            bytes: fc.integer({ min: 0, max: 400 }),
            ttl: fc.integer({ min: 0, max: 50 })
          }),
          fc.record({ op: fc.constant("get"), key: fc.constantFrom("a", "b", "c", "d", "e") }),
          fc.record({ op: fc.constant("advance"), ms: fc.integer({ min: 0, max: 800 }) })
        ),
        { maxLength: 60 }
      )
    ],
    { numRuns: 300 }
  )("totalBytes never exceeds the budget and always equals the sum of live entries", (ops) => {
    const budget = { maxEntries: 4, staleMs: 500, maxBytes: 600, maxEntryBytes: 300 };
    const cache = new TtlCache<number>(budget);
    const keys = ["a", "b", "c", "d", "e"];
    let now = 0;
    for (const op of ops) {
      if (op.op === "set") cache.set(op.key, 1, now, op.ttl, op.bytes);
      else if (op.op === "get") cache.stale(op.key, now);
      else now += op.ms;
      expect(cache.totalBytes).toBeLessThanOrEqual(budget.maxBytes);
      expect(cache.size).toBeLessThanOrEqual(budget.maxEntries);
      const live = keys.map((key) => cache.stale(key, now)?.bytes ?? 0).reduce((sum, bytes) => sum + bytes, 0);
      expect(cache.totalBytes).toBe(live);
    }
  });

  it("drops every entry past its stale window on the next store or lookup (regression WS3 F7)", () => {
    // A manual clock: `now` is the only time the cache sees.
    let now = 0;
    const cache = new TtlCache<string>(options({ staleMs: 1000 }));
    // A long TTL first, so a scan that stopped at the first live entry would miss the short one.
    cache.set("long", "a", now, 5000, 100);
    cache.set("short", "b", now, 10, 100);
    now = 1009;
    cache.set("other", "c", now, 10, 100);
    expect(cache.size).toBe(3);
    now = 1010;
    // Storing another key removes "short" (10 + 1000 reached), without anyone asking for it.
    cache.set("other", "d", now, 10, 100);
    expect(cache.size).toBe(2);
    expect(cache.totalBytes).toBe(200);
    // A lookup of another key sweeps too: "other" ends at 2020, "long" at 6000.
    now = 2019;
    expect(cache.fresh("missing", now)).toBeUndefined();
    expect(cache.size).toBe(2);
    now = 2020;
    expect(cache.fresh("missing", now)).toBeUndefined();
    expect(cache.size).toBe(1);
    now = 6000;
    expect(cache.stale("missing", now)).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(cache.totalBytes).toBe(0);
  });

  propTest.prop(
    [
      fc.array(
        fc.record({
          key: fc.constantFrom("a", "b", "c", "d"),
          ttl: fc.integer({ min: 0, max: 3000 }),
          advance: fc.integer({ min: 0, max: 2000 }),
          get: fc.boolean()
        }),
        { maxLength: 40 }
      )
    ],
    { numRuns: 200 }
  )("after any store or lookup no entry outlives expiresAt + staleMs (regression WS3 F7)", (ops) => {
    const staleMs = 500;
    const cache = new TtlCache<number>(options({ staleMs, maxEntries: 10, maxBytes: 1e6, maxEntryBytes: 1e6 }));
    const ends = new Map<string, number>();
    let now = 0;
    for (const op of ops) {
      now += op.advance;
      if (op.get) cache.stale("none", now);
      else {
        cache.set(op.key, 1, now, op.ttl, 1);
        ends.set(op.key, now + op.ttl + staleMs);
      }
      const alive = [...ends.values()].filter((end) => now < end).length;
      expect(cache.size).toBe(alive);
    }
  });

  it("misses unknown keys", () => {
    expect(new TtlCache<number>().fresh("x", 0)).toBeUndefined();
  });

  it("shares one in-flight task per key and forgets it when done", async () => {
    const cache = new TtlCache<number>();
    let calls = 0;
    let release!: (value: number) => void;
    const task = () => {
      calls++;
      return new Promise<number>((resolve) => {
        release = resolve;
      });
    };
    const first = cache.singleflight("k", task);
    const second = cache.singleflight("k", task);
    release(7);
    expect(await Promise.all([first, second])).toEqual([7, 7]);
    expect(calls).toBe(1);
    await cache.singleflight("k", () => Promise.resolve(8));
    expect(calls).toBe(1);
  });

  it("forgets a failed in-flight task", async () => {
    const cache = new TtlCache<number>();
    await expect(cache.singleflight("k", () => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    expect(await cache.singleflight("k", () => Promise.resolve(1))).toBe(1);
  });
});
