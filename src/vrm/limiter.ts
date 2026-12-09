/**
 * Token bucket matching VRM's documented limit: a rolling window of 200 requests where one request
 * leaves the window every 0.33 s (about 3 requests per second sustained, bursts up to 200).
 *
 * acquire() reserves a slot and returns how long the caller must wait before sending. Waiting
 * callers queue fairly because a reservation can take the balance below zero. A 429 from VRM
 * blocks the bucket until Retry-After has passed (FALLBACK_BLOCK_MS when VRM sent none) and drains
 * it to at most one token, and nothing refills while blocked: the first call queued behind the 429
 * goes when the block ends and the rest follow one refill interval apart, not as a burst.
 *
 * Runtime-agnostic: no Node imports.
 */

export interface BucketOptions {
  readonly capacity: number;
  readonly refillMs: number;
}

export const VRM_BUCKET: BucketOptions = { capacity: 200, refillMs: 330 };

/** Longest block a 429 can set: the Retry-After cap in retry.ts (MAX_RETRY_AFTER_S). */
export const MAX_BLOCK_MS = 3_600_000;

/** Block set by a VRM 429 that carries no Retry-After: long enough to drain and pace the queue. */
export const FALLBACK_BLOCK_MS = 2_000;

export class TokenBucket {
  private tokens: number;
  private last: number;
  private blockedUntil = 0;
  private known = false;

  constructor(
    private readonly options: BucketOptions,
    now: number
  ) {
    this.tokens = options.capacity;
    this.last = now;
  }

  /** Adds the tokens earned since `last`. `last` never moves back (clock skew, or a block ahead). */
  private refill(now: number): void {
    this.tokens = Math.min(this.options.capacity, this.tokens + Math.max(0, now - this.last) / this.options.refillMs);
    this.last = Math.max(this.last, now);
  }

  /**
   * Wait (ms) before a request may be sent if it were reserved now. Does not reserve. Tokens are
   * earned linearly from `last` (the end of a block, while blocked), so no refill is needed here.
   */
  waitFor(now: number): number {
    const forTokens = this.last - now + Math.ceil((1 - this.tokens) * this.options.refillMs);
    return Math.max(0, forTokens, this.blockedUntil - now);
  }

  /** Reserves one request slot and returns the wait in ms. */
  reserve(now: number): number {
    this.refill(now);
    const wait = this.waitFor(now);
    this.tokens -= 1;
    return wait;
  }

  /**
   * Stops all traffic until `until` (epoch ms), used after a 429 with Retry-After. VRM said the
   * window is full, so the bucket keeps at most one token (the slot that frees when the block
   * ends) and earns nothing until then.
   */
  block(until: number, now: number): void {
    this.refill(now);
    // Bounded like Retry-After itself (retry.ts caps it at 1 hour): a blocked bucket cannot be
    // evicted, so an unbounded block would pin its table entry forever.
    this.blockedUntil = Math.max(this.blockedUntil, Math.min(until, now + MAX_BLOCK_MS));
    this.tokens = Math.min(this.tokens, 1);
    this.last = Math.max(this.last, this.blockedUntil);
  }

  /** True while a 429 block is in force. */
  blocked(now: number): boolean {
    return now < this.blockedUntil;
  }

  /** Records that VRM accepted this bucket's credential (see `accepted`). */
  accept(): void {
    this.known = true;
  }

  /** True once VRM answered this credential with anything but 401, 403 or a server error. */
  get accepted(): boolean {
    return this.known;
  }

  /**
   * True when dropping this bucket loses nothing. A blocked bucket always stays. A depleted bucket
   * of an accepted credential stays too, or a fresh one would hand out a new burst of `capacity`
   * while VRM still counts the requests in its window. A credential VRM never accepted pins
   * nothing, whatever its fill level: otherwise a stream of invalid tokens, each spending a slot,
   * could fill the table and lock real tenants out.
   */
  evictable(now: number): boolean {
    this.refill(now);
    return !this.blocked(now) && (!this.known || this.tokens >= this.options.capacity);
  }

  /** Requests that can be sent right now without waiting (for `doctor`). */
  headroom(now: number): number {
    this.refill(now);
    return this.blocked(now) ? 0 : Math.max(0, Math.floor(this.tokens));
  }
}
