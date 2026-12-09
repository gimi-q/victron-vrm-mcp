/**
 * The fleet engine's worker pool: runs one task per site with bounded concurrency, inside a time
 * budget, and returns what it finished plus a cursor for the rest.
 *
 * - Concurrency bounds how many sites are in flight; the request rate is bounded separately by the
 *   shared per-token bucket in the VRM core (src/vrm/limiter.ts), which every task goes through.
 * - Budget: no site is started at or after the deadline. When the deadline passes, sites still in
 *   flight are aborted and become gaps in the cursor; they are retried first on the next call.
 * - Rate limit: a site that fails with rate_limited (after the core's own retries) stops the run
 *   the same way, because every further request would fail too. It becomes a gap.
 * - Auth failure: every site would fail the same way, so it is thrown and fails the whole call.
 * - Any other failure is recorded for that site and the run goes on.
 * - Cancellation: when the caller's signal aborts, in-flight sites are aborted and the abort reason
 *   is thrown.
 *
 * Runtime-agnostic: no Node imports (setTimeout is available in every runtime this targets).
 */
import { isVrmError } from "../vrm/errors.js";
import { START, isComplete } from "./cursor.js";
import type { FleetCursor } from "./cursor.js";

export type StopReason = "time" | "rate_limited";

export interface SiteFailure {
  readonly code: string;
  readonly message: string;
}

export type SiteOutcome<T> =
  | { readonly idSite: number; readonly ok: true; readonly value: T }
  | { readonly idSite: number; readonly ok: false; readonly error: SiteFailure };

/** Resolves after `ms`, or never once `signal` aborts (the pool aborts it when the run ends). */
export type Wait = (ms: number, signal: AbortSignal) => Promise<void>;

export const realWait: Wait = (ms, signal) =>
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
      },
      { once: true }
    );
  });

/** What a pass still has to read, given a cursor and the pass membership decided on this call. */
export interface PassPlan {
  /** Positions to read: the cursor's gaps first, then every position from next on, pass sites only. */
  readonly order: readonly number[];
  /** Pass sites finished on earlier pages (at most the pass sites now below next, outside the gaps). */
  readonly done: number;
  /** Sites in the pass on this call. */
  readonly members: number;
}

/**
 * Plans a pass over `siteIds` from `cursor`. Positions of sites that left the pass are skipped. A
 * site that joined the pass below next is never read and so is not counted in done: the done count
 * carried by the cursor is capped at the pass sites now below next, which makes it exact when sites
 * only joined or only left, and never lower than the truth.
 */
export function planPass(
  siteIds: readonly number[],
  cursor: FleetCursor,
  member: (idSite: number) => boolean = () => true
): PassPlan {
  const isMember = (index: number) => member(siteIds[index] as number);
  const positions = siteIds.map((_, index) => index);
  const below = positions.filter((index) => index < cursor.next && !cursor.gaps.includes(index) && isMember(index));
  const rest = positions.slice(cursor.next);
  return {
    order: [...cursor.gaps, ...rest].filter(isMember),
    done: Math.min(cursor.done, below.length),
    members: positions.filter(isMember).length
  };
}

export interface PoolOptions<T> {
  /** The whole fleet, in a stable order. Cursor positions index into it. */
  readonly siteIds: readonly number[];
  readonly cursor?: FleetCursor | undefined;
  /** Which sites this pass reads (default: all); decided per call, see planPass. */
  readonly member?: ((idSite: number) => boolean) | undefined;
  readonly concurrency: number;
  /** Epoch ms after which no site is started and in-flight sites are aborted. */
  readonly deadlineMs: number;
  readonly now: () => number;
  readonly signal?: AbortSignal | undefined;
  /** Called after each finished site with (finished so far, sites in the pass). */
  readonly onProgress?: ((finished: number, total: number) => void) | undefined;
  readonly task: (idSite: number, signal: AbortSignal) => Promise<T>;
  /** Test seam for the deadline timer. */
  readonly wait?: Wait;
}

export interface PoolRun<T> {
  /** Sites finished by this call, in fleet order. */
  readonly outcomes: readonly SiteOutcome<T>[];
  /** Where the next call resumes; equals the finished state when complete. */
  readonly cursor: FleetCursor;
  readonly complete: boolean;
  readonly stopReason: StopReason | null;
}

const BUDGET_SPENT = "fleet time budget spent";

function failureOf(error: unknown): SiteFailure {
  if (isVrmError(error)) return { code: error.code, message: error.what };
  return { code: "internal", message: error instanceof Error ? error.message : String(error) };
}

export async function runPool<T>(options: PoolOptions<T>): Promise<PoolRun<T>> {
  const { siteIds, now } = options;
  const start = options.cursor ?? START;
  const plan = planPass(siteIds, start, options.member);
  const { order } = plan;
  const gapsToRetry = order.filter((index) => index < start.next).length;
  const outcomes = new Map<number, SiteOutcome<T>>();
  const inFlight = new Set<number>();
  const stop = new AbortController();
  const onCallerAbort = () => {
    stop.abort(options.signal?.reason);
  };
  // An already-aborted signal never fires "abort", so check it once up front.
  if (options.signal?.aborted === true) onCallerAbort();
  else options.signal?.addEventListener("abort", onCallerAbort, { once: true });
  let stopReason: StopReason | null = null;
  let fatal: { error: unknown } | undefined;
  let launched = 0;
  let finished = plan.done;

  const stopped = () => stop.signal.aborted;
  const halt = (reason: StopReason) => {
    stopReason ??= reason;
    stop.abort(new Error(BUDGET_SPENT));
  };
  void (options.wait ?? realWait)(Math.max(0, options.deadlineMs - now()), stop.signal).then(() => {
    halt("time");
  });

  const worker = async (): Promise<void> => {
    while (launched < order.length && !stopped()) {
      if (now() >= options.deadlineMs) {
        halt("time");
        return;
      }
      const index = order[launched] as number;
      launched += 1;
      const idSite = siteIds[index] as number;
      inFlight.add(index);
      try {
        outcomes.set(index, { idSite, ok: true, value: await options.task(idSite, stop.signal) });
      } catch (error) {
        // Aborted by the budget, a rate limit or the caller: the site stays unfinished (a gap).
        if (stopped()) return;
        if (isVrmError(error) && error.code === "auth") {
          fatal = { error };
          stop.abort(error);
          return;
        }
        if (isVrmError(error) && error.code === "rate_limited") {
          halt("rate_limited");
          return;
        }
        outcomes.set(index, { idSite, ok: false, error: failureOf(error) });
      }
      inFlight.delete(index);
      finished += 1;
      options.onProgress?.(finished, plan.members);
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(options.concurrency, order.length)) }, worker));
  } finally {
    options.signal?.removeEventListener("abort", onCallerAbort);
    if (!stop.signal.aborted) stop.abort(new Error("fleet run finished"));
  }
  if (fatal !== undefined) throw fatal.error;
  if (options.signal?.aborted === true) throw options.signal.reason;

  // order is the old gaps, then the pass sites from start.next on, both ascending. Positions not in
  // order (sites outside the pass) are passed over, so next is the first unlaunched position past
  // the old gaps, or the end of the list once everything was launched.
  const next = launched < gapsToRetry ? start.next : (order[launched] ?? siteIds.length);
  const unlaunchedGaps = order.slice(launched, gapsToRetry);
  const cursor: FleetCursor = {
    next,
    gaps: [...inFlight, ...unlaunchedGaps].toSorted((a, b) => a - b),
    done: plan.done + outcomes.size
  };
  const complete = isComplete(cursor, siteIds.length);
  return {
    outcomes: [...outcomes.entries()].toSorted(([a], [b]) => a - b).map(([, outcome]) => outcome),
    cursor,
    complete,
    stopReason: complete ? null : stopReason
  };
}
