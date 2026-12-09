/**
 * Bounded, least-recently-used tables for the per-credential state the runtime shares across
 * requests (rate limiters and circuit breakers). A stream of distinct tokens must not grow memory
 * without limit, yet trimming must never drop state that still protects VRM: a blocked limiter, or
 * the depleted limiter or open breaker of a credential VRM has accepted, would otherwise be "reset"
 * by a fresh entry. State of a credential VRM never accepted pins nothing.
 *
 * So a table evicts the least recently used entries that `evictable` allows, down to `max`. While
 * older entries are still pinned (blocked, depleted or open) it may grow past `max`, but never past
 * `HARD_CAP_FACTOR * max`: at that point it refuses to create state for a new credential and
 * throws `refuse()`. Refusing fails closed: credentials already tracked keep their blocks and
 * breakers, and a caller rotating tokens to pin entries gets local errors instead of either
 * unbounded memory or the power to reset another tenant's 429 block. Pins expire on their own
 * (Retry-After is capped at 1 hour, a breaker opens for a bounded time), so room comes back.
 *
 * Runtime-agnostic: no Node imports.
 */

/** Per-credential entries kept per table before least recently used ones are evicted. */
export const MAX_TRACKED_CREDENTIALS = 1_000;

/** A table never holds more than this many times `max` entries. */
export const HARD_CAP_FACTOR = 2;

/**
 * Returns the entry for `key` and marks it most recently used (Map iteration order is insertion
 * order, so re-inserting moves it to the end). An absent entry is created with `create` after
 * evicting evictable entries down to `max`; if the table is still at its hard cap, `refuse()` is
 * thrown and nothing is created.
 */
export function lruEntry<V>(
  table: Map<string, V>,
  key: string,
  create: () => V,
  evictable: (value: V) => boolean,
  refuse: () => Error,
  max: number = MAX_TRACKED_CREDENTIALS
): V {
  const existing = table.get(key);
  if (existing !== undefined) {
    table.delete(key);
    table.set(key, existing);
    return existing;
  }
  for (const [candidate, entry] of table) {
    if (table.size < max) break;
    if (evictable(entry)) table.delete(candidate);
  }
  if (table.size >= HARD_CAP_FACTOR * max) throw refuse();
  const value = create();
  table.set(key, value);
  return value;
}
