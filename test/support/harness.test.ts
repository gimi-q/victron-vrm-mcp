/** Tests for the test harness itself: B1 agents rely on these behaving exactly as documented. */
import { describe, expect, it } from "vitest";
import { FAKE_BASE_URLS, FakeVrm } from "./fake-vrm.js";
import { FixtureSchema, listFixtures, loadFixture } from "./fixtures.js";
import { ManualClock } from "./clock.js";

describe("fixtures", () => {
  it("every fixture file has valid provenance", () => {
    const all = listFixtures();
    expect(all.map(([domain, name]) => `${domain}/${name}`)).toContain("users/me");
    for (const [domain, name] of all) {
      expect(["demo-live", "spec-example", "user-scrubbed"], `${domain}/${name}`).toContain(
        loadFixture(domain, name).provenance.kind
      );
    }
  });

  it("requires scrubbedBy for user-scrubbed fixtures and rejects unknown kinds", () => {
    const base = { source: "x", capturedAt: "2026-12-07" };
    expect(FixtureSchema.safeParse({ provenance: { ...base, kind: "user-scrubbed" }, body: {} }).success).toBe(false);
    expect(
      FixtureSchema.safeParse({ provenance: { ...base, kind: "user-scrubbed", scrubbedBy: "lead" }, body: {} }).success
    ).toBe(true);
    expect(FixtureSchema.safeParse({ provenance: { ...base, kind: "guess" }, body: {} }).success).toBe(false);
    expect(FixtureSchema.safeParse({ provenance: { ...base, kind: "demo-live" }, body: {}, extra: 1 }).success).toBe(
      false
    );
  });
});

describe("FakeVrm", () => {
  it("answers unscripted requests with a VRM-style 404 and records them", async () => {
    const fake = new FakeVrm();
    const response = await fake.fetch(`${FAKE_BASE_URLS.api}/users/me?x=1`, {
      headers: { "x-authorization": "Token t" }
    });
    expect(response.status).toBe(404);
    expect(fake.requests[0]).toMatchObject({ host: "api", method: "GET", path: "/users/me" });
    expect(fake.requests[0]?.query.get("x")).toBe("1");
  });

  it("serves scripted replies in order, repeating the last, per host", async () => {
    const fake = new FakeVrm().on("GET", "/a", { json: 1 }, { json: 2 }).onReports("GET", "/health", { json: "ok" });
    const read = async (url: string) => await (await fake.fetch(url)).json();
    expect([
      await read(`${FAKE_BASE_URLS.api}/a`),
      await read(`${FAKE_BASE_URLS.api}/a`),
      await read(`${FAKE_BASE_URLS.api}/a`)
    ]).toEqual([1, 2, 2]);
    expect(await read(`${FAKE_BASE_URLS.reports}/health`)).toBe("ok");
    expect(fake.requestsTo("/a")).toHaveLength(3);
  });

  it("refuses requests to any other origin (a real host would mean a leak)", async () => {
    await expect(new FakeVrm().fetch("https://vrmapi.victronenergy.com/v2/users/me")).rejects.toThrow(
      /unexpected origin/
    );
  });

  it("assertNoTokenLeak fails when a known token appears", () => {
    const fake = new FakeVrm();
    fake.secrets.add("secret-token-abc");
    expect(() => {
      fake.assertNoTokenLeak({ nested: ["fine"] });
    }).not.toThrow();
    expect(() => {
      fake.assertNoTokenLeak({ nested: ["xx secret-token-abc"] });
    }).toThrow(/not to contain 'secret-token-abc'/);
  });
});

describe("ManualClock", () => {
  it("advances instantly and records sleeps", async () => {
    const clock = new ManualClock(0);
    await clock.sleep(250);
    clock.advance(50);
    expect(clock.now()).toBe(300);
    expect(clock.sleeps).toEqual([250]);
    await expect(clock.sleep(1, AbortSignal.abort(new Error("x")))).rejects.toThrow("x");
  });
});
