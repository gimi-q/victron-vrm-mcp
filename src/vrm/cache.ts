/**
 * TTL cache with singleflight and stale-on-error.
 *
 * - Keys are sha256(token) + method + URL, so two tokens never share entries.
 * - A fresh entry is served without a request. An expired entry is kept for `staleMs` more and is
 *   served (flagged stale, with its original asOf) only when the upstream call fails with a
 *   retryable error.
 * - Concurrent identical requests share one upstream call (singleflight), cache on or off.
 * - Bounded by count and by bytes: the oldest entries are evicted while there are more than
 *   `maxEntries` entries or their sizes add up to more than `maxBytes`. An entry larger than
 *   `maxEntryBytes` is never stored. Each key holds at most one entry, so the stale copy kept for
 *   stale-on-error is bounded by the same budget.
 * - Nothing outlives its stale window: every lookup and every store first removes all entries
 *   past expiresAt + staleMs. The scan runs only once the earliest such deadline has passed, so it
 *   costs nothing on most calls. An idle process holds entries until its next cache use.
 *
 * Runtime-agnostic: no Node imports.
 */

export interface CacheEntry<T> {
  readonly value: T;
  /** Size charged against the byte budget. */
  readonly bytes: number;
  /** When the value was fetched from VRM (epoch ms). */
  readonly asOf: number;
  readonly expiresAt: number;
}

export interface CacheOptions {
  readonly maxEntries: number;
  readonly staleMs: number;
  /** Total bytes across all entries. */
  readonly maxBytes: number;
  /** Largest single entry that may be stored. */
  readonly maxEntryBytes: number;
}

export const DEFAULT_CACHE: CacheOptions = {
  maxEntries: 500,
  staleMs: 6 * 60 * 60 * 1000,
  maxBytes: 50 * 1024 * 1024,
  maxEntryBytes: 1024 * 1024
};

export class TtlCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly inflight = new Map<string, Promise<unknown>>();
  private bytes = 0;
  /** Earliest expiresAt + staleMs of any entry (a lower bound after removals); +Infinity when empty. */
  private nextSweep = Number.POSITIVE_INFINITY;

  constructor(private readonly options: CacheOptions = DEFAULT_CACHE) {}

  /** A fresh entry, or undefined. */
  fresh(key: string, now: number): CacheEntry<T> | undefined {
    const entry = this.lookup(key, now);
    return entry !== undefined && now < entry.expiresAt ? entry : undefined;
  }

  /** An entry that may be expired but is still inside the stale window, or undefined. */
  stale(key: string, now: number): CacheEntry<T> | undefined {
    return this.lookup(key, now);
  }

  private lookup(key: string, now: number): CacheEntry<T> | undefined {
    this.sweep(now);
    return this.entries.get(key);
  }

  /** Removes every entry past its stale window, once the earliest such deadline has come. */
  private sweep(now: number): void {
    if (now < this.nextSweep) return;
    this.nextSweep = Number.POSITIVE_INFINITY;
    for (const [key, entry] of this.entries) {
      const end = entry.expiresAt + this.options.staleMs;
      if (now >= end) this.remove(key);
      else this.nextSweep = Math.min(this.nextSweep, end);
    }
  }

  /** Stores a value of `bytes` size. Values over maxEntryBytes are not stored (and replace nothing). */
  set(key: string, value: T, now: number, ttlMs: number, bytes: number): void {
    this.sweep(now);
    this.remove(key);
    if (bytes > this.options.maxEntryBytes || bytes > this.options.maxBytes) return;
    this.entries.set(key, { value, bytes, asOf: now, expiresAt: now + ttlMs });
    this.nextSweep = Math.min(this.nextSweep, now + ttlMs + this.options.staleMs);
    this.bytes += bytes;
    while (this.entries.size > this.options.maxEntries || this.bytes > this.options.maxBytes) {
      this.remove(this.entries.keys().next().value as string);
    }
  }

  private remove(key: string): void {
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    this.entries.delete(key);
    this.bytes -= entry.bytes;
  }

  /** Removes every entry whose key matches; returns how many went. In-flight requests are untouched. */
  deleteWhere(match: (key: string) => boolean): number {
    const keys = [...this.entries.keys()].filter(match);
    for (const key of keys) this.remove(key);
    return keys.length;
  }

  /** Total bytes currently stored. */
  get totalBytes(): number {
    return this.bytes;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Runs `task` once per key at a time; concurrent callers with the same key share its result. */
  singleflight<R>(key: string, task: () => Promise<R>): Promise<R> {
    const running = this.inflight.get(key);
    if (running !== undefined) return running as Promise<R>;
    const promise = task().finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }
}
