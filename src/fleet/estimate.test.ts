import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { VRM_BUCKET } from "../vrm/limiter.js";
import { ASSUMED_LATENCY_MS, estimateRun } from "./estimate.js";

describe("estimateRun", () => {
  it("is latency-bound while the burst lasts", () => {
    // 40 requests, 4 at a time: 10 rounds of 400 ms; well inside the 200 burst.
    expect(estimateRun({ sites: 40, requestsPerSite: 1, fixedRequests: 2, concurrency: 4, headroom: 200 })).toEqual({
      requests: 42,
      seconds: 4
    });
  });

  it("is rate-bound beyond the burst: one request per refill interval", () => {
    // 5000 sites: 5002 requests, 4802 beyond a full bucket at 330 ms = 1584.66 s.
    expect(estimateRun({ sites: 5000, requestsPerSite: 1, fixedRequests: 2, concurrency: 4, headroom: null })).toEqual({
      requests: 5002,
      seconds: 1585
    });
  });

  it("uses the live headroom when the limiter reports it", () => {
    expect(estimateRun({ sites: 100, requestsPerSite: 1, fixedRequests: 0, concurrency: 8, headroom: 0 }).seconds).toBe(
      33
    );
  });

  it("honours a custom bucket and never divides by zero concurrency", () => {
    const bucket = { capacity: 10, refillMs: 1000 };
    expect(
      estimateRun({ sites: 20, requestsPerSite: 2, fixedRequests: 0, concurrency: 0, headroom: null, bucket })
    ).toEqual({ requests: 40, seconds: 30 });
  });

  it("is zero for nothing to do", () => {
    expect(estimateRun({ sites: 0, requestsPerSite: 1, fixedRequests: 0, concurrency: 4, headroom: 200 })).toEqual({
      requests: 0,
      seconds: 0
    });
  });

  it("never estimates less than either bound (property)", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 10_000 }),
        fc.integer({ min: 1, max: 8 }),
        fc.option(fc.integer({ min: 0, max: 200 }), { nil: null }),
        (sites, concurrency, headroom) => {
          const { requests, seconds } = estimateRun({
            sites,
            requestsPerSite: 1,
            fixedRequests: 0,
            concurrency,
            headroom
          });
          expect(requests).toBe(sites);
          const rate = (Math.max(0, sites - (headroom ?? VRM_BUCKET.capacity)) * VRM_BUCKET.refillMs) / 1000;
          const latency = (Math.ceil(sites / concurrency) * ASSUMED_LATENCY_MS) / 1000;
          expect(seconds).toBeGreaterThanOrEqual(rate);
          expect(seconds).toBeGreaterThanOrEqual(latency);
          expect(seconds - Math.max(rate, latency)).toBeLessThan(1);
        }
      )
    );
  });
});
