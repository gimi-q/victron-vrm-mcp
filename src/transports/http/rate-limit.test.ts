import { fc, test as fcTest } from "@fast-check/vitest";
import { describe, expect, it } from "vitest";
import { ClientRateLimiter, MAX_TRACKED_CLIENTS } from "./rate-limit.js";

describe("ClientRateLimiter", () => {
  it("allows a burst of perMinute requests, then asks the client to wait", () => {
    const limiter = new ClientRateLimiter(3);
    expect(limiter.take("a", 0)).toEqual({ ok: true });
    expect(limiter.take("a", 0)).toEqual({ ok: true });
    expect(limiter.take("a", 0)).toEqual({ ok: true });
    expect(limiter.take("a", 0)).toEqual({ ok: false, retryAfterSeconds: 20 });
  });

  it("refills evenly over a minute and rounds Retry-After up", () => {
    const limiter = new ClientRateLimiter(60);
    for (let i = 0; i < 60; i++) expect(limiter.take("a", 0).ok).toBe(true);
    expect(limiter.take("a", 1)).toEqual({ ok: false, retryAfterSeconds: 1 });
    expect(limiter.take("a", 999)).toEqual({ ok: false, retryAfterSeconds: 1 });
    expect(limiter.take("a", 1000)).toEqual({ ok: true });
    expect(limiter.take("a", 1000).ok).toBe(false);
  });

  it("does not spend a request when refusing", () => {
    const limiter = new ClientRateLimiter(1);
    expect(limiter.take("a", 0).ok).toBe(true);
    for (let i = 0; i < 5; i++) expect(limiter.take("a", 0).ok).toBe(false);
    expect(limiter.take("a", 60_000).ok).toBe(true);
  });

  it("keeps clients independent", () => {
    const limiter = new ClientRateLimiter(1);
    expect(limiter.take("a", 0).ok).toBe(true);
    expect(limiter.take("a", 0).ok).toBe(false);
    expect(limiter.take("b", 0).ok).toBe(true);
  });

  it("bounds the client table and forgets the least recently seen client", () => {
    const limiter = new ClientRateLimiter(1, 2);
    limiter.take("a", 0);
    limiter.take("b", 0);
    limiter.take("a", 0); // a is now the most recent
    limiter.take("c", 0); // evicts b
    expect(limiter.size).toBe(2);
    expect(limiter.take("a", 0).ok).toBe(false); // still tracked, still empty
    expect(limiter.take("b", 0).ok).toBe(true); // forgotten, so a fresh bucket (evicts c)
    expect(limiter.take("c", 0).ok).toBe(true);
  });

  it("defaults to a large but finite table", () => {
    const limiter = new ClientRateLimiter(1);
    for (let i = 0; i <= MAX_TRACKED_CLIENTS; i++) limiter.take(`c${i}`, 0);
    expect(limiter.size).toBe(MAX_TRACKED_CLIENTS);
    expect(limiter.take("c0", 0).ok).toBe(true);
    expect(limiter.take(`c${MAX_TRACKED_CLIENTS}`, 0).ok).toBe(false);
  });

  fcTest.prop([fc.integer({ min: 1, max: 500 }), fc.array(fc.integer({ min: 0, max: 120_000 }), { maxLength: 300 })])(
    "never admits more than perMinute + elapsed/refill requests",
    (perMinute, offsets) => {
      const limiter = new ClientRateLimiter(perMinute);
      const times = [...offsets].sort((a, b) => a - b);
      let admitted = 0;
      for (const t of times) if (limiter.take("x", t).ok) admitted++;
      const elapsed = times.length === 0 ? 0 : (times.at(-1) as number) - (times[0] as number);
      expect(admitted).toBeLessThanOrEqual(perMinute + Math.floor((elapsed * perMinute) / 60_000) + 1);
    }
  );
});
