/**
 * Dry-run cost estimates for fleet runs: how many VRM requests a run would send and roughly how
 * long it would take, given the shared rate limit (src/vrm/limiter.ts) and the pool's concurrency.
 *
 * The time is the larger of two lower bounds:
 * - rate: requests beyond the bucket's current headroom are spaced one refill interval apart;
 * - latency: each worker sends its share one after another at an assumed round trip.
 * Runtime-agnostic: no Node imports.
 */
import { VRM_BUCKET } from "../vrm/limiter.js";
import type { BucketOptions } from "../vrm/limiter.js";

/** Assumed VRM round trip per request, ms (typical for the v2 API from Europe). */
export const ASSUMED_LATENCY_MS = 400;

export interface EstimateInput {
  /** Sites the run would still read. */
  readonly sites: number;
  readonly requestsPerSite: number;
  /** Requests made once per run (site list, bulk pages). */
  readonly fixedRequests: number;
  readonly concurrency: number;
  /** Requests the bucket can send now; null when unknown (then a full bucket is assumed). */
  readonly headroom: number | null;
  readonly bucket?: BucketOptions;
}

export interface Estimate {
  readonly requests: number;
  readonly seconds: number;
}

/** A dry run's estimate, plus the requests the dry run sent itself and what the run would add. */
export interface DryRunEstimate extends Estimate {
  readonly calls: string;
}

export function estimateRun(input: EstimateInput): Estimate {
  const bucket = input.bucket ?? VRM_BUCKET;
  const perSite = input.sites * input.requestsPerSite;
  const requests = input.fixedRequests + perSite;
  const headroom = input.headroom ?? bucket.capacity;
  const rateMs = Math.max(0, requests - headroom) * bucket.refillMs;
  const latencyMs = Math.ceil(perSite / Math.max(1, input.concurrency)) * ASSUMED_LATENCY_MS;
  return { requests, seconds: Math.ceil(Math.max(rateMs, latencyMs) / 1000) };
}
