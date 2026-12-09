/**
 * Helpers shared by the time-series DTOs (widgets, location).
 *
 * Runtime-agnostic: no Node imports.
 */

/**
 * Evenly picks at most `max` items, always keeping the first and the last (max >= 2).
 * Order is preserved; nothing is interpolated.
 */
export function downsample<T>(items: readonly T[], max: number): T[] {
  if (items.length <= max) return [...items];
  const last = items.length - 1;
  return Array.from({ length: max }, (_, index) => items[Math.round((index * last) / (max - 1))] as T);
}
