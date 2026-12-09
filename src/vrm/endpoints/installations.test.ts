import { beforeEach, describe, expect, it } from "vitest";
import { ManualClock } from "../../../test/support/clock.js";
import { FAKE_BASE_URLS, FakeVrm } from "../../../test/support/fake-vrm.js";
import { loadFixture } from "../../../test/support/fixtures.js";
import type { VrmError } from "../errors.js";
import { VrmHttp } from "../http.js";
import { SystemOverviewResponse, TAG_SOURCES, getSystemOverview, getTags } from "./installations.js";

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

beforeEach(() => {
  fake = new FakeVrm();
});

describe("getSystemOverview", () => {
  it("calls the site's system-overview and drops the gateway's network details at parse time", async () => {
    fake.on("GET", "/installations/151734/system-overview", {
      json: loadFixture("installations", "system-overview").body
    });
    const response = await getSystemOverview(client(), 151734);
    expect(sent()).toEqual(["GET /installations/151734/system-overview"]);
    expect(response.data.records.devices).toHaveLength(9);
    const text = JSON.stringify(response.data);
    for (const leak of ["remoteOnLan", "remoteSupportIp", "remoteSupportPort", "vncPort", "10.230.13.130"])
      expect(text).not.toContain(leak);
  });

  it("accepts lastConnection as a number, a string or false (the spec says string|boolean)", () => {
    for (const lastConnection of [1796664352, "1796664352", false, null]) {
      const body = { success: true, records: { devices: [{ name: "Gateway", lastConnection }] } };
      expect(SystemOverviewResponse.parse(body).records.devices[0]?.lastConnection).toBe(lastConnection);
    }
  });

  it("rejects a body without devices as invalid_response", async () => {
    fake.on("GET", "/installations/1/system-overview", { json: { success: true, records: [] } });
    const error = await getSystemOverview(client(), 1).catch((e: unknown) => e);
    expect((error as VrmError).code).toBe("invalid_response");
  });

  it("refuses a site outside the allowlist without calling VRM", async () => {
    const error = await getSystemOverview(client([1]), 2).catch((e: unknown) => e);
    expect((error as VrmError).code).toBe("site_not_allowed");
    expect(fake.requests).toHaveLength(0);
  });
});

describe("getTags", () => {
  it("sends no filter by default", async () => {
    fake.on("GET", "/installations/7/tags", { json: loadFixture("installations", "tags").body });
    const response = await getTags(client(), { idSite: 7 });
    expect(sent()).toEqual(["GET /installations/7/tags"]);
    expect(response.data.tags).toEqual({ predefined: ["No alarm"], group: ["foo"], team: ["bar"], user: ["baz"] });
  });

  it.each(TAG_SOURCES)("sends filter=%s", async (source) => {
    fake.on("GET", "/installations/7/tags", { json: { success: true, tags: { [source]: ["x"] } } });
    await getTags(client(), { idSite: 7, source });
    expect(sent()).toEqual([`GET /installations/7/tags?filter=${source}`]);
  });

  it("maps the demo account's 403 to forbidden", async () => {
    const fixture = loadFixture("fleet", "forbidden");
    fake.on("GET", "/installations/7/tags", { status: fixture.status ?? 200, json: fixture.body });
    const error = await getTags(client(), { idSite: 7 }).catch((e: unknown) => e);
    expect((error as VrmError).code).toBe("forbidden");
  });
});
