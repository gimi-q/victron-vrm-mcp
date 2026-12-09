import { fc, test as propTest } from "@fast-check/vitest";
import { describe, expect, it } from "vitest";
import { HARD_CAP_FACTOR, MAX_TRACKED_CREDENTIALS, lruEntry } from "./lru.js";

const always = () => true;
const full = () => new Error("table full");

describe("lruEntry", () => {
  it("tracks 1,000 credentials per table by default, with a hard cap of twice that", () => {
    expect(MAX_TRACKED_CREDENTIALS).toBe(1_000);
    expect(HARD_CAP_FACTOR).toBe(2);
    const table = new Map<string, number>();
    for (let i = 0; i < 1_005; i++) lruEntry(table, `k${i}`, () => i, always, full);
    expect(table.size).toBe(1_000);
    expect(table.has("k4")).toBe(false);
    expect(table.has("k5")).toBe(true);
  });

  it("creates once, then returns the same entry", () => {
    const table = new Map<string, { n: number }>();
    const first = lruEntry(table, "a", () => ({ n: 1 }), always, full, 2);
    expect(lruEntry(table, "a", () => ({ n: 2 }), always, full, 2)).toBe(first);
  });

  it("evicts the least recently used entry, not the oldest inserted", () => {
    const table = new Map<string, string>();
    for (const key of ["a", "b", "c"]) lruEntry(table, key, () => key, always, full, 3);
    lruEntry(table, "a", () => "a", always, full, 3);
    lruEntry(table, "d", () => "d", always, full, 3);
    expect([...table.keys()]).toEqual(["c", "a", "d"]);
  });

  it("skips entries that are not evictable and may grow past max up to the hard cap", () => {
    const table = new Map<string, string>();
    for (const key of ["busy", "idle1", "idle2"]) lruEntry(table, key, () => key, always, full, 3);
    const evictable = (value: string) => value !== "busy";
    lruEntry(table, "new1", () => "new1", evictable, full, 3);
    expect([...table.keys()]).toEqual(["busy", "idle2", "new1"]);
    const pinned = () => false;
    for (const key of ["new2", "new3", "new4"]) lruEntry(table, key, () => key, pinned, full, 3);
    expect(table.size).toBe(6);
  });

  it("refuses to create state at the hard cap, without touching what it holds (regression: LRU cap defeat)", () => {
    const table = new Map<string, string>();
    const pinned = () => false;
    for (let i = 0; i < 4; i++) lruEntry(table, `p${i}`, () => `p${i}`, pinned, full, 2);
    let created = false;
    expect(() =>
      lruEntry(
        table,
        "attacker",
        () => {
          created = true;
          return "x";
        },
        pinned,
        full,
        2
      )
    ).toThrow("table full");
    expect(created).toBe(false);
    expect([...table.keys()]).toEqual(["p0", "p1", "p2", "p3"]);
    // Existing credentials are still served at the cap.
    expect(lruEntry(table, "p0", () => "new", pinned, full, 2)).toBe("p0");
    expect([...table.keys()]).toEqual(["p1", "p2", "p3", "p0"]);
  });

  it("makes room again once pinned entries become evictable", () => {
    const table = new Map<string, { pinned: boolean }>();
    const evictable = (value: { pinned: boolean }) => !value.pinned;
    for (let i = 0; i < 4; i++) lruEntry(table, `p${i}`, () => ({ pinned: true }), evictable, full, 2);
    expect(() => lruEntry(table, "late", () => ({ pinned: false }), evictable, full, 2)).toThrow("table full");
    for (const value of table.values()) value.pinned = false;
    lruEntry(table, "late", () => ({ pinned: false }), evictable, full, 2);
    expect([...table.keys()]).toEqual(["p3", "late"]);
  });

  /**
   * Any interleaving of touches of up to 40 distinct keys, pins (a 429 block or an open breaker)
   * and unpins (the block or open time passed): the table never exceeds the hard cap, never
   * evicts a pinned entry, and never refuses a key it already holds.
   */
  propTest.prop(
    [
      fc.integer({ min: 1, max: 6 }),
      fc.array(
        fc.oneof(
          fc.record({ op: fc.constant("touch" as const), key: fc.nat({ max: 39 }) }),
          fc.record({ op: fc.constant("pin" as const), key: fc.nat({ max: 39 }) }),
          fc.record({ op: fc.constant("unpin" as const), key: fc.nat({ max: 39 }) })
        ),
        { maxLength: 300 }
      )
    ],
    { numRuns: 300 }
  )("never grows past the hard cap or evicts a pinned entry", (max, events) => {
    const table = new Map<string, { pinned: boolean }>();
    const evictable = (value: { pinned: boolean }) => !value.pinned;
    for (const { op, key } of events) {
      const name = `k${key}`;
      const entry = table.get(name);
      if (op === "pin" && entry !== undefined) entry.pinned = true;
      else if (op === "unpin" && entry !== undefined) entry.pinned = false;
      else if (op === "touch") {
        const pinnedBefore = [...table].filter(([, value]) => value.pinned).map(([k]) => k);
        const held = entry !== undefined;
        try {
          lruEntry(table, name, () => ({ pinned: false }), evictable, full, max);
          expect(table.has(name)).toBe(true);
        } catch (error) {
          expect(held).toBe(false);
          expect((error as Error).message).toBe("table full");
          expect(table.size).toBe(HARD_CAP_FACTOR * max);
        }
        for (const k of pinnedBefore) expect(table.has(k)).toBe(true);
      }
      expect(table.size).toBeLessThanOrEqual(HARD_CAP_FACTOR * max);
    }
  });
});
