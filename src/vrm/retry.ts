/**
 * Retry policy helpers: Retry-After parsing and full-jitter exponential back-off.
 * Runtime-agnostic: no Node imports.
 */

export interface RetryPolicy {
  /** Retries after the first attempt (GET only). */
  readonly maxRetries: number;
  readonly baseMs: number;
  readonly capMs: number;
  /** A 429 asking to wait longer than this is returned to the caller instead of retried. */
  readonly maxRetryAfterMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxRetries: 2, baseMs: 250, capMs: 4_000, maxRetryAfterMs: 10_000 };

/** Upper bound on any Retry-After we report (VRM never asks for more than minutes). */
export const MAX_RETRY_AFTER_S = 3_600;

/**
 * Parses Retry-After as delta-seconds or an HTTP-date (RFC 9110). Returns whole seconds (>= 0,
 * capped at one hour) or undefined when absent or unparseable.
 */
export function parseRetryAfter(header: string | null, now: number): number | undefined {
  if (header === null) return undefined;
  const value = header.trim();
  if (/^\d+$/.test(value)) return Math.min(Number(value), MAX_RETRY_AFTER_S);
  if (!/[A-Za-z]/.test(value)) return undefined;
  const at = Date.parse(value);
  if (Number.isNaN(at)) return undefined;
  return Math.min(Math.max(0, Math.ceil((at - now) / 1000)), MAX_RETRY_AFTER_S);
}

/** Full jitter: a uniform delay in [0, min(cap, base * 2^attempt)). `random` returns [0, 1). */
export function backoffMs(attempt: number, policy: RetryPolicy, random: () => number): number {
  const ceiling = Math.min(policy.capMs, policy.baseMs * 2 ** attempt);
  return Math.floor(random() * ceiling);
}
