import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { VrmError } from "../vrm/errors.js";
import { MAX_CONCURRENCY, START, isComplete } from "./cursor.js";
import { planPass, realWait, runPool } from "./pool.js";
import type { FleetCursor } from "./cursor.js";
import type { PoolOptions, Wait } from "./pool.js";

const ids = (count: number) => Array.from({ length: count }, (_, index) => 1000 + index);

/** A deadline timer that never fires: the budget is then enforced only by the clock. */
const never: Wait = () => new Promise(() => undefined);

/** A deadline timer that fires after the current burst of microtasks (all quick tasks) settles. */
const afterQuickTasks: Wait = () =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

/** A task that never settles until its signal aborts, like a hung request. */
const hang = (signal: AbortSignal) =>
  new Promise<never>((_, reject) => {
    signal.addEventListener("abort", () => {
      reject(signal.reason as Error);
    });
  });

function base<T>(overrides: Partial<PoolOptions<T>> & Pick<PoolOptions<T>, "task" | "siteIds">): PoolOptions<T> {
  return { concurrency: 4, deadlineMs: Number.POSITIVE_INFINITY, now: () => 0, wait: never, ...overrides };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("runPool", () => {
  it("reads every site once, in fleet order, within the concurrency bound", async () => {
    let running = 0;
    let peak = 0;
    const progress: [number, number][] = [];
    const run = await runPool(
      base({
        siteIds: ids(25),
        concurrency: 3,
        onProgress: (done, total) => progress.push([done, total]),
        task: async (idSite) => {
          running += 1;
          peak = Math.max(peak, running);
          await new Promise((resolve) => setTimeout(resolve, idSite % 3));
          running -= 1;
          return idSite * 2;
        }
      })
    );
    expect(peak).toBe(3);
    expect(run.outcomes.map((outcome) => outcome.idSite)).toEqual(ids(25));
    expect(run.outcomes.every((outcome) => outcome.ok && outcome.value === outcome.idSite * 2)).toBe(true);
    expect(run).toMatchObject({ complete: true, stopReason: null, cursor: { next: 25, gaps: [] } });
    expect(progress).toHaveLength(25);
    expect(progress.at(-1)).toEqual([25, 25]);
    expect(progress.map(([done]) => done)).toEqual(Array.from({ length: 25 }, (_, index) => index + 1));
  });

  it("uses no more workers than there are sites, and at least one", async () => {
    const run = await runPool(base({ siteIds: [], concurrency: 8, task: () => Promise.resolve(1) }));
    expect(run).toEqual({ outcomes: [], cursor: { next: 0, gaps: [], done: 0 }, complete: true, stopReason: null });
    const started: number[] = [];
    await runPool(
      base({
        siteIds: ids(2),
        concurrency: 8,
        task: (idSite) => {
          started.push(idSite);
          return Promise.resolve(idSite);
        }
      })
    );
    expect(started).toEqual(ids(2));
  });

  it("records a failing site and carries on", async () => {
    const run = await runPool(
      base({
        siteIds: ids(4),
        task: (idSite) => {
          if (idSite === 1001) return Promise.reject(new VrmError("forbidden"));
          if (idSite === 1002) return Promise.reject(new Error("boom"));
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a non-Error rejection is the case under test
          if (idSite === 1003) return Promise.reject("plain string");
          return Promise.resolve("ok");
        }
      })
    );
    expect(run.complete).toBe(true);
    expect(run.outcomes).toEqual([
      { idSite: 1000, ok: true, value: "ok" },
      {
        idSite: 1001,
        ok: false,
        error: { code: "forbidden", message: "The token lacks rights on this site (HTTP 403)" }
      },
      { idSite: 1002, ok: false, error: { code: "internal", message: "boom" } },
      { idSite: 1003, ok: false, error: { code: "internal", message: "plain string" } }
    ]);
  });

  it("starts no site at or after the deadline and returns a cursor for the rest", async () => {
    let clock = 0;
    const run = await runPool(
      base({
        siteIds: ids(10),
        concurrency: 1,
        now: () => clock,
        deadlineMs: 3,
        task: (idSite) => {
          clock += 1;
          return Promise.resolve(idSite);
        }
      })
    );
    expect(run.outcomes.map((outcome) => outcome.idSite)).toEqual([1000, 1001, 1002]);
    expect(run).toMatchObject({ complete: false, stopReason: "time", cursor: { next: 3, gaps: [] } });
  });

  it("resumes from a cursor: the gaps first, then the sites never attempted", async () => {
    const order: number[] = [];
    const run = await runPool(
      base({
        siteIds: ids(8),
        concurrency: 1,
        cursor: { next: 5, gaps: [1, 3], done: 3 },
        task: (idSite) => {
          order.push(idSite);
          return Promise.resolve(idSite);
        }
      })
    );
    expect(order).toEqual([1001, 1003, 1005, 1006, 1007]);
    expect(run.cursor).toEqual({ next: 8, gaps: [], done: 8 });
    expect(run.complete).toBe(true);
  });

  it("keeps gaps it did not reach when the deadline passes during them", async () => {
    let clock = 0;
    const run = await runPool(
      base({
        siteIds: ids(8),
        concurrency: 1,
        cursor: { next: 6, gaps: [0, 2, 4], done: 3 },
        now: () => clock,
        deadlineMs: 1,
        task: (idSite) => {
          clock += 1;
          return Promise.resolve(idSite);
        }
      })
    );
    expect(run.outcomes.map((outcome) => outcome.idSite)).toEqual([1000]);
    expect(run.cursor).toEqual({ next: 6, gaps: [2, 4], done: 4 });
    expect(run.stopReason).toBe("time");
  });

  it("aborts sites still in flight when the budget timer fires; they become gaps", async () => {
    const run = await runPool(
      base({
        siteIds: ids(6),
        concurrency: 2,
        wait: afterQuickTasks,
        task: (idSite, signal) => (idSite === 1001 ? hang(signal) : Promise.resolve(idSite))
      })
    );
    expect(run.outcomes.map((outcome) => outcome.idSite)).toEqual([1000, 1002, 1003, 1004, 1005]);
    expect(run).toMatchObject({ complete: false, stopReason: "time", cursor: { next: 6, gaps: [1] } });
  });

  it("waits for the remaining budget, never a negative time", async () => {
    const waits: number[] = [];
    await runPool(
      base({
        siteIds: ids(1),
        now: () => 1000,
        deadlineMs: 1500,
        wait: (ms) => {
          waits.push(ms);
          return new Promise(() => undefined);
        },
        task: () => Promise.resolve(1)
      })
    );
    await runPool(
      base({
        siteIds: [],
        now: () => 2000,
        deadlineMs: 1500,
        wait: (ms) => {
          waits.push(ms);
          return new Promise(() => undefined);
        },
        task: () => Promise.resolve(1)
      })
    );
    expect(waits).toEqual([500, 0]);
  });

  it("stops on a rate limit: the limited site and those in flight become gaps", async () => {
    const run = await runPool(
      base({
        siteIds: ids(6),
        concurrency: 2,
        task: (idSite, signal) => {
          if (idSite === 1002) return Promise.reject(new VrmError("rate_limited", { retryAfterSeconds: 30 }));
          if (idSite === 1001) return hang(signal);
          return Promise.resolve(idSite);
        }
      })
    );
    expect(run.outcomes.map((outcome) => outcome.idSite)).toEqual([1000]);
    expect(run).toMatchObject({ complete: false, stopReason: "rate_limited", cursor: { next: 3, gaps: [1, 2] } });
  });

  it("fails the whole run on a rejected token and aborts the other sites", async () => {
    const aborted: number[] = [];
    const auth = new VrmError("auth");
    await expect(
      runPool(
        base({
          siteIds: ids(5),
          concurrency: 3,
          task: (idSite, signal) => {
            if (idSite === 1002) return Promise.reject(auth);
            signal.addEventListener("abort", () => aborted.push(idSite));
            return hang(signal);
          }
        })
      )
    ).rejects.toBe(auth);
    expect(aborted).toEqual([1000, 1001]);
  });

  it("throws the caller's abort reason and aborts the sites in flight", async () => {
    const caller = new AbortController();
    const reason = new Error("client cancelled");
    let seen: AbortSignal | undefined;
    const pending = runPool(
      base({
        siteIds: ids(3),
        signal: caller.signal,
        task: (_idSite, signal) => {
          seen = signal;
          return hang(signal);
        }
      })
    );
    await Promise.resolve();
    caller.abort(reason);
    await expect(pending).rejects.toBe(reason);
    expect(seen?.aborted).toBe(true);
  });

  it("refuses to start when the caller has already cancelled", async () => {
    const caller = new AbortController();
    caller.abort(new Error("gone"));
    const started: number[] = [];
    await expect(
      runPool(
        base({
          siteIds: ids(3),
          signal: caller.signal,
          task: (idSite) => {
            started.push(idSite);
            return Promise.resolve(idSite);
          }
        })
      )
    ).rejects.toThrow("gone");
    expect(started).toEqual([]);
  });

  it("stops the budget timer when the run ends, and detaches from the caller's signal", async () => {
    const caller = new AbortController();
    let timerSignal: AbortSignal | undefined;
    await runPool(
      base({
        siteIds: ids(2),
        signal: caller.signal,
        wait: (_ms, signal) => {
          timerSignal = signal;
          return new Promise(() => undefined);
        },
        task: (idSite) => Promise.resolve(idSite)
      })
    );
    expect(timerSignal?.aborted).toBe(true);
    // A late cancel after the run has no effect on anything.
    expect(() => {
      caller.abort();
    }).not.toThrow();
  });

  it("reads every site exactly once over resumed pages, whatever stops each page (property)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 60 }),
        fc.integer({ min: 1, max: MAX_CONCURRENCY }),
        fc.integer({ min: 1, max: 15 }),
        fc.func(fc.boolean()),
        async (size, concurrency, budget, hangsOnce) => {
          const siteIds = ids(size);
          const attempts = new Map<number, number>();
          const read: number[] = [];
          let clock = 0;
          let cursor: FleetCursor = START;
          for (let page = 0; page < 200 && !isComplete(cursor, size); page += 1) {
            const run = await runPool({
              siteIds,
              cursor,
              concurrency,
              now: () => clock,
              deadlineMs: clock + budget,
              wait: afterQuickTasks,
              task: (idSite, signal) => {
                clock += 1;
                const attempt = (attempts.get(idSite) ?? 0) + 1;
                attempts.set(idSite, attempt);
                return attempt === 1 && hangsOnce(idSite) ? hang(signal) : Promise.resolve(idSite);
              }
            });
            read.push(...run.outcomes.map((outcome) => outcome.idSite));
            expect(run.cursor.gaps.length).toBeLessThanOrEqual(MAX_CONCURRENCY);
            expect(run.cursor.next - run.cursor.gaps.length).toBeGreaterThanOrEqual(cursor.next - cursor.gaps.length);
            cursor = run.cursor;
          }
          expect(isComplete(cursor, size)).toBe(true);
          expect(read.toSorted((a, b) => a - b)).toEqual(siteIds);
        }
      ),
      { numRuns: 60 }
    );
  });
});

describe("pass membership", () => {
  const even = (idSite: number) => idSite % 2 === 0;

  it("plans only pass sites, gaps first, and caps done at the pass sites below next", () => {
    expect(planPass(ids(6), START, even)).toEqual({ order: [0, 2, 4], done: 0, members: 3 });
    expect(planPass(ids(6), START)).toEqual({ order: [0, 1, 2, 3, 4, 5], done: 0, members: 6 });
    // Gap 1 left the pass (odd); gap 2 is still in it. Below next outside the gaps: 0 only.
    expect(planPass(ids(6), { next: 3, gaps: [1, 2], done: 2 }, even)).toEqual({ order: [2, 4], done: 1, members: 3 });
    // A done count at or below the pass sites below next is kept as is.
    expect(planPass(ids(6), { next: 5, gaps: [], done: 2 }, even)).toMatchObject({ done: 2, order: [] });
    expect(planPass(ids(6), { next: 5, gaps: [], done: 3 }, even)).toMatchObject({ done: 3 });
    expect(planPass(ids(6), { next: 6, gaps: [], done: 4 }, even)).toMatchObject({ done: 3 });
  });

  it("reads only pass sites, skips the rest without a request, and counts progress over the pass", async () => {
    const read: number[] = [];
    const progress: [number, number][] = [];
    const run = await runPool(
      base({
        siteIds: ids(7),
        member: even,
        concurrency: 2,
        onProgress: (done, total) => progress.push([done, total]),
        task: (idSite) => {
          read.push(idSite);
          return Promise.resolve(idSite);
        }
      })
    );
    expect(read).toEqual([1000, 1002, 1004, 1006]);
    expect(run).toMatchObject({ complete: true, cursor: { next: 7, gaps: [], done: 4 } });
    expect(progress).toEqual([
      [1, 4],
      [2, 4],
      [3, 4],
      [4, 4]
    ]);
  });

  it("stops at the first unread pass site, past the skipped ones", async () => {
    let clock = 0;
    const run = await runPool(
      base({
        siteIds: [1, 3, 4, 5, 7, 8],
        member: even,
        concurrency: 1,
        now: () => clock,
        deadlineMs: 1,
        task: (idSite) => {
          clock += 1;
          return Promise.resolve(idSite);
        }
      })
    );
    // Site 4 (position 2) was read; the next pass site is 8 at position 5.
    expect(run.cursor).toEqual({ next: 5, gaps: [], done: 1 });
    expect(run.complete).toBe(false);
  });

  it("does not read a site that joined below next, and leaves it out of done", async () => {
    let member = (idSite: number) => idSite !== 1002;
    let clock = 0;
    const first = await runPool(
      base({
        siteIds: ids(6),
        member: (idSite) => member(idSite),
        concurrency: 1,
        now: () => clock,
        deadlineMs: 3,
        task: (idSite) => {
          clock += 1;
          return Promise.resolve(idSite);
        }
      })
    );
    // 1000, 1001 and 1003 read; 1002 passed over.
    expect(first.cursor).toEqual({ next: 4, gaps: [], done: 3 });
    member = () => true;
    const second = await runPool(
      base({
        siteIds: ids(6),
        member: (idSite) => member(idSite),
        cursor: first.cursor,
        task: (id) => Promise.resolve(id)
      })
    );
    expect(second.outcomes.map((outcome) => outcome.idSite)).toEqual([1004, 1005]);
    // Complete over the list, but 5 of the 6 pass sites done: 1002 is not covered.
    expect(second).toMatchObject({ complete: true, cursor: { next: 6, gaps: [], done: 5 } });
  });

  it("drops a gap whose site left the pass, and keeps unlaunched gaps that are still in it", async () => {
    let clock = 0;
    const run = await runPool(
      base({
        siteIds: ids(8),
        member: (idSite) => idSite !== 1002,
        cursor: { next: 6, gaps: [0, 2, 4], done: 3 },
        concurrency: 1,
        now: () => clock,
        deadlineMs: 1,
        task: (idSite) => {
          clock += 1;
          return Promise.resolve(idSite);
        }
      })
    );
    expect(run.outcomes.map((outcome) => outcome.idSite)).toEqual([1000]);
    expect(run.cursor).toEqual({ next: 6, gaps: [4], done: 4 });
  });

  it("reads each pass site at most once while membership changes between pages (property)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 40 }),
        fc.array(fc.func(fc.boolean()), { minLength: 1, maxLength: 6 }),
        fc.integer({ min: 1, max: 6 }),
        async (size, memberships, budget) => {
          const siteIds = ids(size);
          const reads = new Map<number, number>();
          let clock = 0;
          let cursor: FleetCursor = START;
          for (let page = 0; page < 100 && !isComplete(cursor, size); page += 1) {
            const membership = memberships[page % memberships.length] as (idSite: number) => boolean;
            const member = (idSite: number) => membership(idSite);
            const plan = planPass(siteIds, cursor, member);
            const run = await runPool({
              siteIds,
              cursor,
              member,
              concurrency: 2,
              now: () => clock,
              deadlineMs: clock + budget,
              wait: never,
              task: (idSite) => {
                clock += 1;
                expect(member(idSite)).toBe(true);
                reads.set(idSite, (reads.get(idSite) ?? 0) + 1);
                return Promise.resolve(idSite);
              }
            });
            // done never exceeds the pass, and grows by exactly the sites read on this page.
            expect(run.cursor.done).toBe(plan.done + run.outcomes.length);
            expect(run.cursor.done).toBeLessThanOrEqual(plan.members);
            cursor = run.cursor;
          }
          expect(isComplete(cursor, size)).toBe(true);
          expect([...reads.values()].every((count) => count === 1)).toBe(true);
        }
      ),
      { numRuns: 80 }
    );
  });
});

describe("realWait", () => {
  it("resolves after the delay", async () => {
    vi.useFakeTimers();
    let done = false;
    void realWait(1000, new AbortController().signal).then(() => {
      done = true;
    });
    await vi.advanceTimersByTimeAsync(999);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toBe(true);
  });

  it("clears its timer when the signal aborts", async () => {
    vi.useFakeTimers();
    const controller = new AbortController();
    let done = false;
    void realWait(1000, controller.signal).then(() => {
      done = true;
    });
    controller.abort();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2000);
    expect(done).toBe(false);
  });
});
