/**
 * Class-wide check (B2-G, after the raceAbort fix in race-abort.test.ts): every place in src/vrm
 * where one promise is shared by several callers, raced against a caller's signal, or left behind
 * when a caller returns early. Each is driven in every ordering of "caller aborts" against "shared
 * work settles" (abort before the call, during it, after it settled), with the shared work both
 * succeeding and failing. Any unhandled rejection fails the test.
 *
 * Shared promises in src/vrm (audited 2026-12-08):
 * 1. GET singleflight (cache.singleflight) raced per caller by raceAbort.
 * 2. The demo login (runtime.demo.pending), shared by every caller and raced by raceAbort.
 * 3. The retry back-off sleep inside a shared GET.
 * 4. The limiter wait (clock.sleep): shared GETs wait without a signal, POSTs with the caller's.
 * Not promise-based, so not covered here: the circuit breaker (synchronous state) and the token
 * hash (tokenKey, a sha256 promise that cannot be aborted and does not fail for a string).
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as z from "zod";
import { createLogger } from "../../src/log.js";
import { VrmHttp, createVrmRuntime } from "../../src/vrm/http.js";
import { DEMO_TOKEN, FAKE_BASE_URLS, FakeVrm } from "../support/fake-vrm.js";
import type { AuthConfig } from "../../src/vrm/http.js";
import type { Clock } from "../../src/vrm/clock.js";
import type { FakeReply } from "../support/fake-vrm.js";

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

beforeEach(() => {
  process.on("unhandledRejection", onUnhandled);
});

afterEach(async () => {
  await tick();
  process.off("unhandledRejection", onUnhandled);
  const seen = [...unhandled];
  unhandled.length = 0;
  expect(seen, "unhandled rejections").toEqual([]);
});

/**
 * A clock whose sleeps wait until the test opens it (and reject when their signal aborts). Once
 * open, sleeps (also later ones) pass at once. asleep() resolves when a sleep is pending, so a
 * test can act "during" a wait without depending on timing.
 */
class GateClock implements Clock {
  current = Date.UTC(2026, 11, 8, 12);
  private opened = false;
  private readonly sleeping: { ms: number; resolve: () => void }[] = [];
  private readonly watchers: (() => void)[] = [];
  now(): number {
    return this.current;
  }
  sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(signal.reason as Error);
        return;
      }
      if (this.opened) {
        this.current += ms;
        resolve();
        return;
      }
      signal?.addEventListener("abort", () => {
        reject(signal.reason as Error);
      });
      this.sleeping.push({ ms, resolve });
      for (const watcher of this.watchers.splice(0)) watcher();
    });
  }
  asleep(): Promise<void> {
    return this.sleeping.length > 0
      ? Promise.resolve()
      : new Promise((resolve) => {
          this.watchers.push(resolve);
        });
  }
  open(): void {
    this.opened = true;
    for (const sleeper of this.sleeping.splice(0)) {
      this.current += sleeper.ms;
      sleeper.resolve();
    }
  }
}

/** A reply the test settles by hand. */
function gate() {
  let open: (reply: FakeReply) => void = () => undefined;
  const reply = new Promise<FakeReply>((resolve) => {
    open = resolve;
  });
  return {
    reply,
    open: (value: FakeReply) => {
      open(value);
    }
  };
}

const OK: FakeReply = { json: { success: true, user: { id: 1 } } };
const FAIL: FakeReply = { status: 401, json: { success: false, errors: "Invalid token" } };

function client(fake: FakeVrm, auth: AuthConfig = { kind: "token", token: "t-0123456789", tokenKind: "Token" }) {
  const clock = new GateClock();
  const http = new VrmHttp({
    auth,
    timeoutMs: 60_000,
    cache: true,
    logger: createLogger({ level: "silent" }),
    runtime: createVrmRuntime(),
    testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS, clock, random: () => 0 }
  });
  return { http, clock };
}

const me = (http: VrmHttp, signal?: AbortSignal) =>
  http.getJson({ route: "users.me", ...(signal === undefined ? {} : { signal }) }, z.unknown());

/**
 * Observes a caller's promise at once, as a real caller awaiting it would, so only rejections of
 * promises nobody holds can show up as unhandled. Resolves to the value or the rejection reason.
 */
type Outcome = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly error: unknown };
const observe = (promise: Promise<unknown>): Promise<Outcome> =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error: unknown) => ({ ok: false, error })
  );

const ORDERINGS = ["before", "during", "after"] as const;
const OUTCOMES = [
  ["succeeds", OK],
  ["fails", FAIL]
] as const;

describe("GET singleflight raced per caller", () => {
  for (const ordering of ORDERINGS) {
    for (const [outcome, reply] of OUTCOMES) {
      it(`caller A aborts ${ordering} the shared request, which ${outcome}; caller B is unaffected`, async () => {
        const upstream = gate();
        const fake = new FakeVrm().on("GET", "/users/me", () => upstream.reply);
        const { http } = client(fake);
        const a = new AbortController();
        const reason = new Error("A cancelled");
        if (ordering === "before") a.abort(reason);
        const first = observe(me(http, a.signal));
        const second = observe(me(http));
        await tick();
        if (ordering === "during") a.abort(reason);
        upstream.open(reply);
        await tick();
        // "After" means after the shared work settled: wait for it, then cancel.
        if (ordering === "after") await second;
        if (ordering === "after") a.abort(reason);
        if (ordering === "after") {
          if (outcome === "succeeds") expect(await first).toMatchObject({ ok: true, value: { status: 200 } });
          else expect(await first).toMatchObject({ ok: false, error: { code: "auth" } });
        } else {
          expect(await first).toEqual({ ok: false, error: reason });
        }
        if (outcome === "succeeds") expect(await second).toMatchObject({ ok: true, value: { status: 200 } });
        else expect(await second).toMatchObject({ ok: false, error: { code: "auth" } });
        expect(fake.requests).toHaveLength(1);
      });
    }
  }
});

describe("demo login shared by every caller", () => {
  for (const ordering of ORDERINGS) {
    for (const [outcome, login] of [
      ["succeeds", { json: { token: DEMO_TOKEN } }],
      ["fails", { status: 500, body: "<html>down</html>" }]
    ] as const) {
      it(`a caller aborts ${ordering} the shared demo login, which ${outcome}`, async () => {
        const upstream = gate();
        const fake = new FakeVrm().on("GET", "/auth/loginAsDemo", () => upstream.reply).on("GET", "/users/me", OK);
        const { http, clock } = client(fake, { kind: "demo" });
        const a = new AbortController();
        const reason = new Error("A cancelled");
        if (ordering === "before") a.abort(reason);
        const first = observe(me(http, a.signal));
        const second = observe(me(http));
        await tick();
        if (ordering === "during") a.abort(reason);
        upstream.open(login);
        // A failed login is retried (5xx) after a back-off; let those sleeps pass.
        clock.open();
        // "After" means after the shared work settled: wait for it, then cancel.
        if (ordering === "after") await second;
        if (ordering === "after") a.abort(reason);
        if (ordering !== "after") expect(await first).toEqual({ ok: false, error: reason });
        if (outcome === "succeeds") expect(await second).toMatchObject({ ok: true, value: { status: 200 } });
        else expect(await second).toMatchObject({ ok: false, error: { code: "upstream_unavailable" } });
        expect(fake.requestsTo("/auth/loginAsDemo").length).toBeGreaterThanOrEqual(1);
      });
    }
  }
});

describe("retry back-off inside a shared GET", () => {
  for (const ordering of ORDERINGS) {
    it(`the first caller aborts ${ordering} the back-off; the other caller still gets the retried answer`, async () => {
      const fake = new FakeVrm().on("GET", "/users/me", { status: 503, body: "<html>busy</html>" }, OK);
      const { http, clock } = client(fake);
      const a = new AbortController();
      const reason = new Error("A cancelled");
      if (ordering === "before") a.abort(reason);
      const first = observe(me(http, a.signal));
      const second = observe(me(http));
      // The first attempt fails with 503; the shared run then sleeps before retrying.
      if (ordering === "during") {
        await clock.asleep();
        a.abort(reason);
      }
      clock.open();
      // "After" means after the shared work settled: wait for it, then cancel.
      if (ordering === "after") await second;
      if (ordering === "after") a.abort(reason);
      if (ordering === "after") expect(await first).toMatchObject({ ok: true, value: { status: 200 } });
      else expect(await first).toEqual({ ok: false, error: reason });
      expect(await second).toMatchObject({ ok: true, value: { status: 200 } });
    });
  }
});

describe("limiter wait", () => {
  for (const ordering of ORDERINGS) {
    it(`a POST caller aborts ${ordering} its limiter wait`, async () => {
      const fake = new FakeVrm().on("POST", "/users/1/get-site-id", {
        json: { success: true, records: { site_id: "5" } }
      });
      const { http, clock } = client(fake);
      // Spend the burst so the next request has to wait for a slot.
      const runtime = (http as unknown as { runtime: { limiters: Map<string, { reserve(now: number): number }> } })
        .runtime;
      await http.rateHeadroom();
      const bucket = [...runtime.limiters.values()][0];
      for (let index = 0; index < 200; index += 1) bucket?.reserve(clock.now());
      const a = new AbortController();
      const reason = new Error("A cancelled");
      if (ordering === "before") a.abort(reason);
      const call = observe(
        http.getJson(
          {
            route: "users.getSiteId",
            params: { idUser: 1 },
            body: { installation_identifier: "abc" },
            signal: a.signal
          },
          z.unknown()
        )
      );
      if (ordering === "during") {
        await clock.asleep();
        a.abort(reason);
      }
      clock.open();
      // "After" means after the shared work settled: wait for it, then cancel.
      if (ordering === "after") await call;
      if (ordering === "after") a.abort(reason);
      if (ordering === "after") expect(await call).toMatchObject({ ok: true, value: { status: 200 } });
      else expect(await call).toEqual({ ok: false, error: reason });
    });

    it(`a shared GET keeps waiting for its slot when the first caller aborts ${ordering}`, async () => {
      const fake = new FakeVrm().on("GET", "/users/me", OK);
      const { http, clock } = client(fake);
      await http.rateHeadroom();
      const runtime = (http as unknown as { runtime: { limiters: Map<string, { reserve(now: number): number }> } })
        .runtime;
      const bucket = [...runtime.limiters.values()][0];
      for (let index = 0; index < 200; index += 1) bucket?.reserve(clock.now());
      const a = new AbortController();
      const reason = new Error("A cancelled");
      if (ordering === "before") a.abort(reason);
      const first = observe(me(http, a.signal));
      const second = observe(me(http));
      if (ordering === "during") {
        await clock.asleep();
        a.abort(reason);
      }
      clock.open();
      // "After" means after the shared work settled: wait for it, then cancel.
      if (ordering === "after") await second;
      if (ordering === "after") a.abort(reason);
      if (ordering === "after") expect(await first).toMatchObject({ ok: true, value: { status: 200 } });
      else expect(await first).toEqual({ ok: false, error: reason });
      expect(await second).toMatchObject({ ok: true, value: { status: 200 } });
    });
  }
});
