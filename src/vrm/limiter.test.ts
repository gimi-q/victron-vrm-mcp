import { describe, expect, it } from "vitest";
import { MAX_RETRY_AFTER_S } from "./retry.js";
import { MAX_BLOCK_MS, TokenBucket, VRM_BUCKET } from "./limiter.js";

describe("TokenBucket", () => {
  it("matches VRM's documented window: 200 burst, one every 330 ms", () => {
    expect(VRM_BUCKET).toEqual({ capacity: 200, refillMs: 330 });
  });

  it("allows a burst of 200 without waiting, then spaces requests 330 ms apart", () => {
    const bucket = new TokenBucket(VRM_BUCKET, 0);
    for (let i = 0; i < 200; i++) expect(bucket.reserve(0)).toBe(0);
    expect(bucket.reserve(0)).toBe(330);
    expect(bucket.reserve(0)).toBe(660);
    expect(bucket.headroom(0)).toBe(0);
  });

  it("refills over time up to capacity", () => {
    const bucket = new TokenBucket({ capacity: 2, refillMs: 100 }, 0);
    bucket.reserve(0);
    bucket.reserve(0);
    expect(bucket.waitFor(0)).toBe(100);
    expect(bucket.waitFor(50)).toBe(50);
    expect(bucket.waitFor(100)).toBe(0);
    expect(bucket.headroom(10_000)).toBe(2);
  });

  it("does not refill or move back when the clock goes backwards", () => {
    const bucket = new TokenBucket({ capacity: 1, refillMs: 100 }, 1000);
    bucket.reserve(1000);
    // The next token is earned at 1100 whatever the clock says now.
    expect(bucket.waitFor(500)).toBe(600);
    expect(bucket.waitFor(1000)).toBe(100);
    expect(bucket.waitFor(1100)).toBe(0);
  });

  it("blocks until Retry-After has passed, keeping the later of two blocks", () => {
    const bucket = new TokenBucket(VRM_BUCKET, 0);
    bucket.block(5000, 0);
    bucket.block(1000, 0);
    expect(bucket.blocked(4999)).toBe(true);
    expect(bucket.blocked(5000)).toBe(false);
    expect(bucket.waitFor(0)).toBe(5000);
    expect(bucket.headroom(4999)).toBe(0);
    expect(bucket.waitFor(5000)).toBe(0);
  });

  it("drains on a 429 so queued calls pace out after Retry-After (regression WS3 F3)", () => {
    const bucket = new TokenBucket(VRM_BUCKET, 0);
    bucket.block(20_000, 0);
    const waits = Array.from({ length: 4 }, () => bucket.reserve(0));
    expect(waits).toEqual([20_000, 20_330, 20_660, 20_990]);
    // Nothing is earned during the block; refilling starts when it ends.
    expect(bucket.headroom(20_000)).toBe(0);
    expect(bucket.headroom(20_000 + 4 * 330)).toBe(1);
  });

  it("keeps the debt of calls already queued when a 429 arrives", () => {
    const bucket = new TokenBucket({ capacity: 1, refillMs: 100 }, 0);
    bucket.reserve(0);
    bucket.reserve(0);
    bucket.block(1000, 50);
    // Balance -0.5 at the block (half a token earned by 50): 1.5 tokens to earn after 1000.
    expect(bucket.waitFor(50)).toBe(950 + 150);
  });

  it("earns what was due before the block, but no more than one slot", () => {
    const bucket = new TokenBucket({ capacity: 10, refillMs: 100 }, 0);
    for (let i = 0; i < 10; i++) bucket.reserve(0);
    bucket.block(1000, 500);
    expect(bucket.waitFor(500)).toBe(500);
    bucket.reserve(500);
    expect(bucket.waitFor(500)).toBe(600);
  });

  it("waitFor does not reserve", () => {
    const bucket = new TokenBucket({ capacity: 1, refillMs: 100 }, 0);
    expect(bucket.waitFor(0)).toBe(0);
    expect(bucket.waitFor(0)).toBe(0);
    expect(bucket.reserve(0)).toBe(0);
    expect(bucket.reserve(0)).toBe(100);
  });

  it("caps a block at the Retry-After maximum of 1 hour, so a blocked entry always expires", () => {
    expect(MAX_BLOCK_MS).toBe(MAX_RETRY_AFTER_S * 1000);
    const bucket = new TokenBucket(VRM_BUCKET, 0);
    bucket.block(10 * MAX_BLOCK_MS, 1000);
    expect(bucket.blocked(1000 + MAX_BLOCK_MS - 1)).toBe(true);
    expect(bucket.blocked(1000 + MAX_BLOCK_MS)).toBe(false);
  });

  it("is evictable only when not blocked and refilled to capacity (regression WS3 F3)", () => {
    const bucket = new TokenBucket({ capacity: 2, refillMs: 100 }, 0);
    expect(bucket.evictable(0)).toBe(true);
    bucket.reserve(0);
    // Until VRM accepts the credential, a depleted bucket pins nothing.
    expect(bucket.accepted).toBe(false);
    expect(bucket.evictable(0)).toBe(true);
    bucket.accept();
    expect(bucket.accepted).toBe(true);
    expect(bucket.evictable(0)).toBe(false);
    expect(bucket.evictable(99)).toBe(false);
    expect(bucket.evictable(100)).toBe(true);
    bucket.block(1000, 100);
    // Blocked, then still refilling after the block: one token left, one to earn from 1000 on.
    expect(bucket.evictable(999)).toBe(false);
    expect(bucket.evictable(1099)).toBe(false);
    expect(bucket.evictable(1100)).toBe(true);
  });
});
