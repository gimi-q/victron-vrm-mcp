import { beforeEach, describe, expect, it } from "vitest";
import { ManualClock } from "../../../test/support/clock.js";
import { FAKE_BASE_URLS, FakeVrm } from "../../../test/support/fake-vrm.js";
import { loadFixture } from "../../../test/support/fixtures.js";
import { VrmError } from "../errors.js";
import { VrmHttp } from "../http.js";
import {
  InstallationsResponse,
  SearchResponse,
  UsersMeResponse,
  getMe,
  listInstallations,
  rateHeadroom,
  resolveIdUser,
  searchInstallations
} from "./users.js";
import type { VrmClient } from "../http.js";

let fake: FakeVrm;
let vrm: VrmHttp;

function client(allowedSites?: readonly number[]): VrmHttp {
  return new VrmHttp({
    auth: { kind: "token", token: "tok-abcdef", tokenKind: "Token" },
    timeoutMs: 1000,
    cache: false,
    allowedSites,
    testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS, clock: new ManualClock() }
  });
}

const failure = async (promise: Promise<unknown>): Promise<VrmError> => {
  const error = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(VrmError);
  return error as VrmError;
};

const sent = () => fake.requests.map((r) => `${r.method} ${r.path}${r.query.size > 0 ? `?${r.query.toString()}` : ""}`);

beforeEach(() => {
  fake = new FakeVrm();
  vrm = client();
});

describe("getMe", () => {
  it("calls GET /users/me and validates the demo-live fixture", async () => {
    const fixture = loadFixture("users", "me");
    fake.on("GET", "/users/me", { json: fixture.body });
    const response = await getMe(vrm);
    expect(response.data).toEqual(UsersMeResponse.parse(fixture.body));
    expect(sent()).toEqual(["GET /users/me"]);
  });

  it("passes the cancellation signal through", async () => {
    fake.on("GET", "/users/me", { hang: true });
    const controller = new AbortController();
    const pending = getMe(vrm, controller.signal);
    controller.abort(new Error("stop"));
    await expect(pending).rejects.toThrow("stop");
  });

  it("turns an unexpected shape into invalid_response", async () => {
    fake.on("GET", "/users/me", { json: { success: true, user: { id: "x" } } });
    expect((await failure(getMe(vrm))).code).toBe("invalid_response");
  });

  it("tolerates fields VRM adds later", () => {
    // Unknown keys are accepted and stripped, so they never reach a DTO.
    expect(UsersMeResponse.parse({ success: true, user: { id: 1, name: "n", brandNew: true }, extra: 1 })).toEqual({
      success: true,
      user: { id: 1, name: "n" }
    });
  });
});

describe("resolveIdUser", () => {
  it("uses the given id without a request", async () => {
    expect(await resolveIdUser(vrm, 7)).toBe(7);
    expect(fake.requests).toHaveLength(0);
  });

  it("looks up the token's own user when no id is given", async () => {
    fake.on("GET", "/users/me", { json: loadFixture("users", "me").body });
    expect(await resolveIdUser(vrm, undefined)).toBe(22);
    expect(sent()).toEqual(["GET /users/me"]);
  });
});

describe("listInstallations", () => {
  it("sends neither extended nor idSite by default and parses all 7 demo sites", async () => {
    fake.on("GET", "/users/22/installations", { json: loadFixture("users", "installations").body });
    const response = await listInstallations(vrm, { idUser: 22 });
    expect(sent()).toEqual(["GET /users/22/installations"]);
    expect(response.data.records.map((r) => r.idSite)).toEqual([
      151734, 151755, 219742, 928708, 374891, 209689, 722303
    ]);
  });

  it("sends extended=1 and the idSite filter when asked", async () => {
    fake.on("GET", "/users/22/installations", { json: loadFixture("users", "installations-idsite").body });
    await listInstallations(vrm, { idUser: 22, idSite: 151734, extended: true });
    expect(sent()).toEqual(["GET /users/22/installations?extended=1&idSite=151734"]);
  });

  it("does not send extended=0 for extended false", async () => {
    fake.on("GET", "/users/22/installations", { json: { success: true, records: [] } });
    await listInstallations(vrm, { idUser: 22, extended: false });
    expect(sent()).toEqual(["GET /users/22/installations"]);
  });

  it("parses the extended demo fixture and drops undeclared fields such as the raw attributes", () => {
    const parsed = InstallationsResponse.parse(loadFixture("users", "installations-extended").body);
    const [first] = parsed.records;
    expect(first).toMatchObject({ idSite: 151734, alarm: false, num_alarms: 0, accessLevel: 0 });
    expect(first?.view_permissions).toMatchObject({ settings: true, diagnostics: false });
    expect(JSON.stringify(parsed)).not.toMatch(/Latitude|mqtt47|guiHash/);
  });

  // Regression (live demo smoke 2026-12-08): demo site 722303 came with "tags": false, and the
  // strict array schema turned vrm_capabilities and both fleet tools into invalid_response.
  it.each([false, true])("reads tags: %s as no tags instead of rejecting the whole list", (tags) => {
    const parsed = InstallationsResponse.parse({
      success: true,
      records: [
        { idSite: 151734, name: "35ft Yacht", tags: [{ name: "No alarm", source: "predefined" }] },
        { idSite: 722303, name: "Small Electric Boat", tags }
      ]
    });
    expect(parsed.records.map((record) => record.tags)).toEqual([[{ name: "No alarm", source: "predefined" }], null]);
  });

  it("still rejects a tags value that is neither a list nor a boolean", () => {
    expect(
      InstallationsResponse.safeParse({ success: true, records: [{ idSite: 1, name: "n", tags: "x" }] }).success
    ).toBe(false);
  });

  it("keeps only allowed sites when VRM_ALLOWED_SITES is set", async () => {
    fake.on("GET", "/users/22/installations", { json: loadFixture("users", "installations").body });
    const response = await listInstallations(client([219742]), { idUser: 22 });
    expect(response.data.records.map((r) => r.idSite)).toEqual([219742]);
  });

  it("refuses an idSite filter outside the allowlist without calling VRM", async () => {
    expect((await failure(listInstallations(client([1]), { idUser: 22, idSite: 2 }))).code).toBe("site_not_allowed");
    expect(fake.requests).toHaveLength(0);
  });
});

describe("searchInstallations", () => {
  it("sends the query and parses the demo result", async () => {
    const fixture = loadFixture("users", "search");
    fake.on("GET", "/users/22/search", { json: fixture.body });
    const response = await searchInstallations(vrm, { idUser: 22, query: "yacht" });
    expect(sent()).toEqual(["GET /users/22/search?query=yacht"]);
    expect(response.data).toEqual(SearchResponse.parse(fixture.body));
    expect(response.data.results.map((r) => r.site_id)).toEqual([151734, 151755]);
  });

  it("maps VRM's 400 for an empty search to bad_request with VRM's words", async () => {
    const fixture = loadFixture("users", "search-no-query");
    fake.on("GET", "/users/22/search", { status: fixture.status ?? 200, json: fixture.body });
    const error = await failure(searchInstallations(vrm, { idUser: 22, query: " " }));
    expect(error.code).toBe("bad_request");
    expect(error.why).toBe("No search string has been provided.");
  });

  it("filters results to the allowlist", async () => {
    fake.on("GET", "/users/22/search", { json: loadFixture("users", "search").body });
    const response = await searchInstallations(client([151755]), { idUser: 22, query: "yacht" });
    expect(response.data.results.map((r) => r.site_id)).toEqual([151755]);
  });
});

describe("rateHeadroom", () => {
  it("reads the real core's limiter", async () => {
    expect(await rateHeadroom(vrm)).toBe(200);
  });

  it("is null for a client that does not track it", async () => {
    const stub: VrmClient = {
      demo: false,
      request: () => Promise.reject(new Error("x")),
      getJson: () => Promise.reject(new Error("x"))
    };
    expect(await rateHeadroom(stub)).toBeNull();
  });
});
