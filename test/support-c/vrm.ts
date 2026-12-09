/** A real VrmHttp wired to a fresh fake VRM, for endpoint tests of the alarms, diagnostics and dess domains. */
import { ManualClock } from "../support/clock.js";
import { FAKE_BASE_URLS, FakeVrm } from "../support/fake-vrm.js";
import { VrmHttp } from "../../src/vrm/http.js";

export function fakeVrmClient(): { fake: FakeVrm; vrm: VrmHttp } {
  const fake = new FakeVrm();
  const vrm = new VrmHttp({
    auth: { kind: "token", token: "tok-abcdef", tokenKind: "Token" },
    timeoutMs: 1000,
    cache: false,
    testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS, clock: new ManualClock() }
  });
  return { fake, vrm };
}

/** The query of the only request sent to `path`, as a plain object. */
export function sentQuery(fake: FakeVrm, path: string): Record<string, string> {
  const requests = fake.requestsTo(path);
  if (requests.length !== 1) throw new Error(`expected one request to ${path}, got ${requests.length}`);
  return Object.fromEntries((requests[0] as { query: URLSearchParams }).query);
}
