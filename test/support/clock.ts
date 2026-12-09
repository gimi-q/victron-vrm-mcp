import type { Clock } from "../../src/vrm/clock.js";

/**
 * Deterministic clock. sleep() advances time instantly and records the requested delay, so tests
 * assert exact back-off and limiter waits without real timers.
 */
export class ManualClock implements Clock {
  readonly sleeps: number[] = [];

  constructor(public current = Date.UTC(2026, 11, 7, 12, 0, 0)) {}

  now(): number {
    return this.current;
  }

  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) return Promise.reject(signal.reason as Error);
    this.sleeps.push(ms);
    this.current += ms;
    return Promise.resolve();
  }

  advance(ms: number): void {
    this.current += ms;
  }
}
