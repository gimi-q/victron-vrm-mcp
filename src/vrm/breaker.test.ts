import { describe, expect, it } from "vitest";
import { CircuitBreaker, DEFAULT_BREAKER, MAX_OPEN_MS } from "./breaker.js";

describe("CircuitBreaker", () => {
  it("defaults to 5 failures and 30 s open", () => {
    expect(DEFAULT_BREAKER).toEqual({ threshold: 5, openMs: 30_000 });
  });

  it("opens after the threshold of consecutive failures", () => {
    const breaker = new CircuitBreaker({ threshold: 3, openMs: 1000 });
    breaker.failure(0);
    breaker.failure(0);
    expect(breaker.state(0)).toBe("closed");
    expect(breaker.request(0)).toEqual({ allowed: true });
    breaker.failure(100);
    expect(breaker.state(100)).toBe("open");
    expect(breaker.request(600)).toEqual({ allowed: false, retryAfterMs: 500 });
  });

  it("a success resets the count", () => {
    const breaker = new CircuitBreaker({ threshold: 2, openMs: 1000 });
    breaker.failure(0);
    breaker.success();
    breaker.failure(0);
    expect(breaker.state(0)).toBe("closed");
  });

  it("half-open lets exactly one probe through", () => {
    const breaker = new CircuitBreaker({ threshold: 1, openMs: 1000 });
    breaker.failure(0);
    expect(breaker.state(1000)).toBe("half-open");
    expect(breaker.request(1000)).toEqual({ allowed: true });
    expect(breaker.request(1000)).toEqual({ allowed: false, retryAfterMs: 1000 });
  });

  it("a successful probe closes, a failed probe reopens", () => {
    const ok = new CircuitBreaker({ threshold: 1, openMs: 1000 });
    ok.failure(0);
    ok.request(1000);
    ok.success();
    expect(ok.state(1000)).toBe("closed");

    const bad = new CircuitBreaker({ threshold: 1, openMs: 1000 });
    bad.failure(0);
    bad.request(1000);
    bad.failure(1000);
    expect(bad.state(1500)).toBe("open");
    expect(bad.request(2000)).toEqual({ allowed: true });
  });

  it("a neutral outcome frees the probe slot without closing", () => {
    const breaker = new CircuitBreaker({ threshold: 1, openMs: 1000 });
    breaker.failure(0);
    breaker.request(1000);
    breaker.neutral();
    expect(breaker.state(1000)).toBe("half-open");
    expect(breaker.request(1000)).toEqual({ allowed: true });
  });

  it("is evictable only when neither open nor probing, once its credential is accepted", () => {
    const breaker = new CircuitBreaker({ threshold: 1, openMs: 1000 });
    expect(breaker.evictable(0)).toBe(true);
    breaker.failure(0);
    // A credential VRM never accepted pins nothing, even with its breaker open.
    expect(breaker.evictable(999)).toBe(true);
    breaker.accept();
    expect(breaker.evictable(999)).toBe(false);
    expect(breaker.evictable(1000)).toBe(true);
    breaker.request(1000);
    expect(breaker.evictable(1000)).toBe(false);
    breaker.neutral();
    expect(breaker.evictable(1000)).toBe(true);
  });

  it("caps the open time at 5 minutes, so an open breaker always expires", () => {
    expect(MAX_OPEN_MS).toBe(300_000);
    const breaker = new CircuitBreaker({ threshold: 1, openMs: 10 * MAX_OPEN_MS });
    breaker.failure(0);
    expect(breaker.state(MAX_OPEN_MS - 1)).toBe("open");
    expect(breaker.state(MAX_OPEN_MS)).toBe("half-open");
  });
});
