import { beforeEach, describe, expect, it } from "vitest";
import { ManualClock } from "../../../test/support/clock.js";
import { FAKE_BASE_URLS, FakeVrm } from "../../../test/support/fake-vrm.js";
import { loadFixture } from "../../../test/support/fixtures.js";
import type { VrmError } from "../errors.js";
import { VrmHttp } from "../http.js";
import {
  AccessTokensResponse,
  InvitesResponse,
  getGroupsOverview,
  getInstallationUsers,
  getInvites,
  listAccessTokens,
  searchByDataAttributes
} from "./fleet.js";

let fake: FakeVrm;

function client(allowedSites?: readonly number[]): VrmHttp {
  return new VrmHttp({
    auth: { kind: "token", token: "tok-abcdef", tokenKind: "Token" },
    timeoutMs: 1000,
    cache: false,
    allowedSites,
    testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS, clock: new ManualClock() }
  });
}

const sent = () => fake.requests.map((r) => `${r.method} ${r.path}${r.query.size > 0 ? `?${r.query.toString()}` : ""}`);
const code = async (promise: Promise<unknown>) => ((await promise.catch((e: unknown) => e)) as VrmError).code;
const body = (name: string) => loadFixture("fleet", name).body;

beforeEach(() => {
  fake = new FakeVrm();
});

describe("getInstallationUsers", () => {
  it("calls the site's users route and parses the spec example", async () => {
    fake.on("GET", "/installations/151734/users", { json: body("installation-users") });
    const response = await getInstallationUsers(client(), 151734);
    expect(sent()).toEqual(["GET /installations/151734/users"]);
    expect(response.data.users?.[0]).toEqual({
      idUser: 1234,
      name: "Andrew",
      email: "andrew@example.com",
      accessLevel: 1
    });
  });

  it("accepts a monitoring user's reply with only some arrays", async () => {
    fake.on("GET", "/installations/1/users", { json: { success: true, users: [{ idUser: 5 }] } });
    expect((await getInstallationUsers(client(), 1)).data.invites).toBeUndefined();
  });

  it("maps the demo account's 403 to forbidden", async () => {
    const fixture = loadFixture("fleet", "forbidden");
    fake.on("GET", "/installations/1/users", { status: fixture.status ?? 200, json: fixture.body });
    expect(await code(getInstallationUsers(client(), 1))).toBe("forbidden");
  });

  it("refuses a site outside the allowlist", async () => {
    expect(await code(getInstallationUsers(client([1]), 2))).toBe("site_not_allowed");
    expect(fake.requests).toHaveLength(0);
  });
});

describe("getInvites", () => {
  it("parses the live demo reply (all lists empty, transfers present)", async () => {
    fake.on("GET", "/users/22/invites", { json: body("invites-demo") });
    const response = await getInvites(client(), 22);
    expect(sent()).toEqual(["GET /users/22/invites"]);
    expect(response.data.data.transfersIncoming).toEqual([]);
  });

  it("never keeps the invite key", () => {
    const parsed = InvitesResponse.parse(body("invites"));
    expect(JSON.stringify(body("invites"))).toContain("inviteKey");
    expect(JSON.stringify(parsed)).not.toContain("inviteKey");
    expect(JSON.stringify(parsed)).not.toContain("abcdef123344");
  });

  it("is refused under an allowlist (transfers cannot be bounded)", async () => {
    expect(await code(getInvites(client([1]), 22))).toBe("site_not_allowed");
  });
});

describe("getGroupsOverview", () => {
  it("parses the spec example", async () => {
    fake.on("GET", "/users/22/groups-overview", { json: body("groups-overview") });
    const response = await getGroupsOverview(client(), 22);
    expect(sent()).toEqual(["GET /users/22/groups-overview"]);
    expect(response.data.teams[0]?.siteIds).toEqual([101, 102]);
    expect(response.data.installationGroups[0]?.viaTeams?.[0]?.name).toBe("Installers BV");
  });

  it("is refused under an allowlist (groups aggregate sites)", async () => {
    expect(await code(getGroupsOverview(client([101]), 22))).toBe("site_not_allowed");
  });

  it("needs both lists", async () => {
    fake.on("GET", "/users/22/groups-overview", { json: { success: true, teams: [] } });
    expect(await code(getGroupsOverview(client(), 22))).toBe("invalid_response");
  });
});

describe("listAccessTokens", () => {
  it("parses the spec shape with string ids and times", async () => {
    fake.on("GET", "/users/22/accesstokens", { json: body("access-tokens") });
    const response = await listAccessTokens(client(), 22);
    expect(sent()).toEqual(["GET /users/22/accesstokens"]);
    expect(response.data.tokens[1]).toEqual({
      idAccessToken: "1002",
      name: "MCP server",
      scope: "all",
      createdOn: "1764547200",
      expires: "1796083200"
    });
  });

  it("drops a token value if VRM ever sends one", () => {
    const parsed = AccessTokensResponse.parse({
      success: true,
      tokens: [{ idAccessToken: 1, name: "n", token: "SECRET-VALUE", accessToken: "SECRET-2" }]
    });
    expect(JSON.stringify(parsed)).not.toMatch(/SECRET/);
  });
});

describe("searchByDataAttributes", () => {
  it("sends query, page and count and keeps value_<code> keys", async () => {
    fake.on("GET", "/installation-data-attributes", { json: body("installation-data-attributes") });
    const response = await searchByDataAttributes(client(), { query: "bs>=50,au=(1,2)", page: 2, count: 10 });
    expect(sent()).toEqual(["GET /installation-data-attributes?query=bs%3E%3D50%2Cau%3D%281%2C2%29&page=2&count=10"]);
    expect(response.data.records[0]).toMatchObject({ idSite: 151734, value_bs: 87.5 });
  });

  it("omits page and count when not given", async () => {
    fake.on("GET", "/installation-data-attributes", { json: { success: true, records: [], attributes: [] } });
    await searchByDataAttributes(client(), { query: "bs" });
    expect(sent()).toEqual(["GET /installation-data-attributes?query=bs"]);
  });

  it("maps VRM's 422 (too many conditions) to bad_request", async () => {
    fake.on("GET", "/installation-data-attributes", {
      status: 422,
      json: { success: false, error_code: "validation", errors: ["At most 5 conditions"], num_records: 0 }
    });
    const error = (await searchByDataAttributes(client(), { query: "a,b,c,d,e,f" }).catch(
      (e: unknown) => e
    )) as VrmError;
    expect(error.code).toBe("bad_request");
    expect(error.why).toBe("At most 5 conditions");
  });

  it("filters records to the allowlist (one site per record)", async () => {
    fake.on("GET", "/installation-data-attributes", { json: body("installation-data-attributes") });
    const response = await searchByDataAttributes(client([219742]), { query: "bs" });
    expect(response.data.records.map((record) => record.idSite)).toEqual([219742]);
    expect(response.data.attributes.map((attribute) => attribute.code)).toEqual(["bs", "lt", "lg"]);
  });

  it("drops records without a usable site id under an allowlist", async () => {
    fake.on("GET", "/installation-data-attributes", {
      json: { success: true, records: [{ idSite: "x" }, { description: "no id" }, { idSite: 5 }], attributes: [] }
    });
    const response = await searchByDataAttributes(client([5]), { query: "bs" });
    expect(response.data.records).toEqual([{ idSite: 5 }]);
  });
});
