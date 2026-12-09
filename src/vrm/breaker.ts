/**
 * Circuit breaker. The runtime keeps one per VRM host, route class and credential (see
 * breakerKey in http.ts), and counts one outcome per logical request, not per retry. After `threshold` consecutive failures (5xx, HTML maintenance
 * pages, timeouts, network errors) it opens for `openMs` and fails fast. Then it lets a single
 * probe through (half-open): success closes it, failure opens it again. Rate limiting (429) and
 * client errors (4xx) are not failures of the host and do not count.
 *
 * Runtime-agnostic: no Node imports.
 */

export interface BreakerOptions {
  readonly threshold: number;
  readonly openMs: number;
}

export const DEFAULT_BREAKER: BreakerOptions = { threshold: 5, openMs: 30_000 };

/** Longest time a breaker stays open before a probe (only code sets openMs; no env variable). */
export const MAX_OPEN_MS = 300_000;

export type BreakerState = "closed" | "open" | "half-open";

export type BreakerDecision = { readonly allowed: true } | { readonly allowed: false; readonly retryAfterMs: number };

export class CircuitBreaker {
  private failures = 0;
  private openUntil = 0;
  private probing = false;
  private known = false;

  private readonly options: BreakerOptions;

  /** openMs is clamped to MAX_OPEN_MS: an open breaker cannot be evicted, so it must expire. */
  constructor(options: BreakerOptions = DEFAULT_BREAKER) {
    this.options = { threshold: options.threshold, openMs: Math.min(options.openMs, MAX_OPEN_MS) };
  }

  state(now: number): BreakerState {
    if (this.failures < this.options.threshold) return "closed";
    return now < this.openUntil ? "open" : "half-open";
  }

  /** Asks to send a request. In half-open state only one probe is allowed at a time. */
  request(now: number): BreakerDecision {
    const state = this.state(now);
    if (state === "closed") return { allowed: true };
    if (state === "open") return { allowed: false, retryAfterMs: this.openUntil - now };
    if (this.probing) return { allowed: false, retryAfterMs: this.options.openMs };
    this.probing = true;
    return { allowed: true };
  }

  success(): void {
    this.failures = 0;
    this.probing = false;
  }

  failure(now: number): void {
    this.failures += 1;
    this.probing = false;
    if (this.failures >= this.options.threshold) this.openUntil = now + this.options.openMs;
  }

  /**
   * True when dropping this breaker loses nothing that protects VRM: it is not open and no probe
   * is in flight. A closed breaker's partial failure count may be lost; that only delays opening.
   */
  evictable(now: number): boolean {
    return !this.known || (this.state(now) !== "open" && !this.probing);
  }

  /** Records that VRM accepted this breaker's credential; until then an open breaker pins nothing. */
  accept(): void {
    this.known = true;
  }

  /** Releases a half-open probe slot without judging the host (e.g. the call hit a 4xx). */
  neutral(): void {
    this.probing = false;
  }
}
