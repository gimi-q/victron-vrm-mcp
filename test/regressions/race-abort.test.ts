/**
 * Regression (B2-G, found by the fleet engine tests): a GET whose caller signal was already
 * aborted returned the abort at once but left the shared (singleflight) request unobserved, so
 * when that request later failed, Node reported an unhandled rejection. The fleet pool aborts
 * in-flight sites when its time budget or a rate limit stops a run, which made this routine.
 */
import { afterEach, describe, expect, it } from "vitest";
import * as z from "zod";
import { createLogger } from "../../src/log.js";
import { VrmHttp, createVrmRuntime } from "../../src/vrm/http.js";
import { ManualClock } from "../support/clock.js";
import { FAKE_BASE_URLS, FakeVrm } from "../support/fake-vrm.js";

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);

afterEach(() => {
  process.off("unhandledRejection", onUnhandled);
  unhandled.length = 0;
});

describe("VrmHttp with an already-aborted caller signal", () => {
  it("rejects with the abort reason and still observes the shared request's failure", async () => {
    process.on("unhandledRejection", onUnhandled);
    const fake = new FakeVrm().on("GET", "/users/me", {
      status: 401,
      json: { success: false, errors: "Invalid token" }
    });
    const http = new VrmHttp({
      auth: { kind: "token", token: "t-0123456789", tokenKind: "Token" },
      timeoutMs: 5000,
      cache: true,
      logger: createLogger({ level: "silent" }),
      runtime: createVrmRuntime(),
      testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS, clock: new ManualClock(), random: () => 0 }
    });
    const caller = new AbortController();
    const reason = new Error("budget spent");
    caller.abort(reason);
    await expect(http.getJson({ route: "users.me", signal: caller.signal }, z.unknown())).rejects.toBe(reason);
    // Let the shared request fail and the runtime report anything left unhandled.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fake.requests).toHaveLength(1);
    expect(unhandled).toEqual([]);
  });
});
