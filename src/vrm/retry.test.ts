import { fc, test as propTest } from "@fast-check/vitest";
import { describe, expect, it } from "vitest";
import { DEFAULT_RETRY, MAX_RETRY_AFTER_S, backoffMs, parseRetryAfter } from "./retry.js";

const NOW = Date.UTC(2026, 11, 7, 12, 0, 0);

describe("parseRetryAfter", () => {
  it.each([
    ["5", 5],
    [" 0 ", 0],
    ["120", 120],
    ["999999", MAX_RETRY_AFTER_S],
    ["Mon, 07 Dec 2026 12:00:30 GMT", 30],
    ["Mon, 07 Dec 2026 12:00:00 GMT", 0],
    ["Mon, 07 Dec 2026 11:00:00 GMT", 0],
    ["Mon, 07 Dec 2026 12:00:00 GMT".replace("12:00:00", "12:00:01"), 1],
    ["Tue, 08 Dec 2026 12:00:00 GMT", MAX_RETRY_AFTER_S]
  ])("parses %j as %d s", (header, seconds) => {
    expect(parseRetryAfter(header, NOW)).toBe(seconds);
  });

  it("rounds a partial second up", () => {
    expect(parseRetryAfter("Mon, 07 Dec 2026 12:00:01 GMT", NOW - 500)).toBe(2);
  });

  it.each([null, "", "-5", "1.5", "soon", "Funday, 99 Foo 2026"])("ignores %j", (header) => {
    expect(parseRetryAfter(header, NOW)).toBeUndefined();
  });
});

describe("backoffMs", () => {
  it("defaults to 2 retries, 250 ms base, 4 s cap, 10 s max Retry-After", () => {
    expect(DEFAULT_RETRY).toEqual({ maxRetries: 2, baseMs: 250, capMs: 4000, maxRetryAfterMs: 10_000 });
  });

  it("doubles the ceiling per attempt up to the cap", () => {
    const almostOne = () => 0.999_999;
    expect(backoffMs(0, DEFAULT_RETRY, almostOne)).toBe(249);
    expect(backoffMs(1, DEFAULT_RETRY, almostOne)).toBe(499);
    expect(backoffMs(4, DEFAULT_RETRY, almostOne)).toBe(3999);
    expect(backoffMs(10, DEFAULT_RETRY, almostOne)).toBe(3999);
    expect(backoffMs(3, DEFAULT_RETRY, () => 0)).toBe(0);
    expect(backoffMs(1, DEFAULT_RETRY, () => 0.5)).toBe(250);
  });

  propTest.prop([fc.integer({ min: 0, max: 30 }), fc.double({ min: 0, max: 0.999_999_9, noNaN: true })])(
    "stays within [0, min(cap, base * 2^attempt))",
    (attempt, random) => {
      const delay = backoffMs(attempt, DEFAULT_RETRY, () => random);
      expect(delay).toBeGreaterThanOrEqual(0);
      expect(delay).toBeLessThan(Math.min(DEFAULT_RETRY.capMs, DEFAULT_RETRY.baseMs * 2 ** attempt));
      expect(Number.isInteger(delay)).toBe(true);
    }
  );
});
