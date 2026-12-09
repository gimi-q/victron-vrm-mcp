/**
 * Per-client request rate limit for the HTTP entries (self-hosted Node and the hosted Worker).
 *
 * One token bucket per client key (the remote address, or CF-Connecting-IP on Workers): bursts of
 * up to `perMinute` requests, refilled evenly over a minute. The table of clients is bounded; when
 * it is full the least recently seen client is forgotten, so a flood of distinct addresses costs
 * memory proportional to the bound, not to the flood.
 *
 * Runtime-agnostic: reuses the VRM core's TokenBucket, no Node imports.
 */
import { TokenBucket } from "../../vrm/limiter.js";

export const MAX_TRACKED_CLIENTS = 10_000;
const MINUTE_MS = 60_000;

export type RateDecision = { readonly ok: true } | { readonly ok: false; readonly retryAfterSeconds: number };

export class ClientRateLimiter {
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly refillMs: number;

  constructor(
    private readonly perMinute: number,
    private readonly maxClients: number = MAX_TRACKED_CLIENTS
  ) {
    this.refillMs = MINUTE_MS / perMinute;
  }

  /** Number of clients currently tracked (for tests and metrics). */
  get size(): number {
    return this.buckets.size;
  }

  /** Spends one request for `client` if its bucket allows it; never waits. */
  take(client: string, now: number): RateDecision {
    let bucket = this.buckets.get(client);
    if (bucket === undefined) {
      bucket = new TokenBucket({ capacity: this.perMinute, refillMs: this.refillMs }, now);
    } else {
      this.buckets.delete(client);
    }
    // Re-inserting keeps the Map in least-recently-seen order.
    this.buckets.set(client, bucket);
    if (this.buckets.size > this.maxClients) {
      this.buckets.delete(this.buckets.keys().next().value as string);
    }
    const wait = bucket.waitFor(now);
    if (wait > 0) return { ok: false, retryAfterSeconds: Math.ceil(wait / 1000) };
    bucket.reserve(now);
    return { ok: true };
  }
}
