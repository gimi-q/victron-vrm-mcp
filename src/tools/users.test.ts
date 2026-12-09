/**
 * Users domain tool tests: contract tests against the listed outputSchema with provenance-tagged
 * fixtures, the error matrix, PII masking, the site allowlist, demo labelling and token leaks.
 */
import { describe, expect, it } from "vitest";
import { connectHttp } from "../../test/support/clients.js";
import { assertMatchesOutputSchema } from "../../test/support/contract.js";
import { loadFixture } from "../../test/support/fixtures.js";
import { localIsoIn } from "../../test/support/zone.js";
import { registrationHost } from "../../test/support/host.js";
import { TEST_TOKEN, testServer } from "../../test/support/server.js";
import { register } from "./users.js";
import type { FakeReply } from "../../test/support/fake-vrm.js";
import { structuredOf } from "../../test/support/tool-error.js";

const ME = loadFixture("users", "me");
const INSTALLATIONS = loadFixture("users", "installations");
const EXTENDED = loadFixture("users", "installations-extended");
const SEARCH = loadFixture("users", "search");
const FORBIDDEN = loadFixture("fleet", "forbidden");

interface Structured {
  data: Record<string, unknown>;
  meta: { demo: boolean };
  error: { code: string; retryable: boolean; retryAfterSeconds?: number; nextTool?: string; why?: string };
}

/** One connected client on a fresh server; call() returns the result and its parsed structuredContent. */
async function session(env: Record<string, string> = { VRM_TOKEN: TEST_TOKEN }) {
  const server = testServer(env);
  const { client, close } = await connectHttp(server.factory, "modern");
  const { tools } = await client.listTools();
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return { result, structured: structuredOf(result) as Structured };
  };
  const contract = async (name: string, args: Record<string, unknown> = {}) => {
    const out = await call(name, args);
    expect(out.result.isError, JSON.stringify(out.result.content)).toBeUndefined();
    assertMatchesOutputSchema(
      tools.find((tool) => tool.name === name)!,
      structuredOf(out.result)
    );
    server.fake.assertNoTokenLeak(out.result);
    return out.structured;
  };
  return { ...server, tools, call, contract, close };
}

/** Input-schema rejections come from the SDK: text only, no structuredContent. */
function expectInputError(
  result: { isError?: boolean | undefined; structuredContent?: unknown; content: unknown },
  tool: string,
  detail: string
): void {
  expect(result.isError).toBe(true);
  expect(structuredOf(result)).toBeUndefined();
  expect((result.content as { text: string }[])[0]?.text).toBe(
    `Input validation error: Invalid arguments for tool ${tool}: ${detail}`
  );
}

const sent = (fake: { requests: { method: string; path: string; query: URLSearchParams }[] }) =>
  fake.requests.map((r) => `${r.method} ${r.path}${r.query.size > 0 ? `?${r.query.toString()}` : ""}`);

describe("registration", () => {
  it("registers five core tools and no legacy users tools", () => {
    const host = registrationHost();
    register(host);
    expect(host.queued.map((tool) => [tool.name, tool.toolset])).toEqual([
      ["vrm_get_user_me", "core"],
      ["vrm_list_installations", "core"],
      ["vrm_search_user_installations", "core"],
      ["vrm_find_site_id", "core"],
      ["vrm_capabilities", "core"]
    ]);
    for (const tool of host.queued) expect(tool.output.shape).not.toHaveProperty("endpoint");
  });
});

describe("vrm_get_user_me", () => {
  it("returns the account (contract test against the listed outputSchema)", async () => {
    const s = await session();
    s.fake.on("GET", "/users/me", { json: ME.body });
    const structured = await s.contract("vrm_get_user_me");
    await s.close();
    expect(ME.provenance.kind).toBe("demo-live");
    expect(structured).toEqual({
      data: {
        idUser: 22,
        name: "Demo User",
        email: "d***@victronenergy.com",
        country: "The Netherlands",
        accessLevel: 0,
        idAccessToken: null
      },
      meta: { demo: false, asOf: "2026-12-07T12:00:00.000Z", stale: false, cached: false }
    });
  });

  it("shows the full email only with VRM_EXPOSE_PII=1", async () => {
    const s = await session({ VRM_TOKEN: TEST_TOKEN, VRM_EXPOSE_PII: "1" });
    s.fake.on("GET", "/users/me", { json: ME.body });
    const { structured } = await s.call("vrm_get_user_me");
    await s.close();
    expect(structured.data.email).toBe("demo@victronenergy.com");
  });

  it("labels demo data and never returns the demo token", async () => {
    const s = await session({ VRM_DEMO: "1" });
    s.fake.withDemoLogin().on("GET", "/users/me", { json: ME.body });
    const { result, structured } = await s.call("vrm_get_user_me");
    await s.close();
    expect(structured.meta.demo).toBe(true);
    s.fake.assertNoTokenLeak(result);
  });

  it("explains a missing token instead of failing silently", async () => {
    const s = await session({});
    const { result } = await s.call("vrm_get_user_me");
    await s.close();
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toMatch(
      /^vrm_get_user_me failed: VRM_TOKEN is not set\.\nWhy: .*\nRetryable: no\.\nHint: Set VRM_TOKEN .*--demo/
    );
    expect(s.fake.requests).toHaveLength(0);
  });
});

describe("vrm_list_installations", () => {
  it("looks up the user, then lists the 7 demo sites (contract)", async () => {
    const s = await session();
    s.fake.on("GET", "/users/me", { json: ME.body }).on("GET", "/users/22/installations", { json: INSTALLATIONS.body });
    const structured = await s.contract("vrm_list_installations");
    await s.close();
    expect(INSTALLATIONS.provenance.kind).toBe("demo-live");
    expect(sent(s.fake)).toEqual(["GET /users/me", "GET /users/22/installations"]);
    expect(structured.data).toMatchObject({ idUser: 22, count: 7 });
    // Without extended=1 the extended fields are null, not missing.
    expect((structured.data.installations as Record<string, unknown>[])[0]).toEqual({
      idSite: 151734,
      name: "35ft Yacht",
      identifier: "d41243cd7c66",
      timezone: "Africa/Casablanca",
      owner: true,
      accessLevel: 0,
      lastSeen: null,
      activeAlarms: null,
      tags: null
    });
    expect((structured.data.installations as { name: string }[]).map((site) => site.name)).toEqual([
      "35ft Yacht",
      "50ft Yacht",
      "ESS System",
      "Multi-hull / dual-drive",
      "Multiple EV Chargers",
      "Off-grid",
      "Small Electric Boat"
    ]);
  });

  it("uses a given idUser, the idSite filter and extended without looking up the user", async () => {
    const s = await session();
    s.fake.on("GET", "/users/22/installations", { json: EXTENDED.body });
    const structured = await s.contract("vrm_list_installations", { idUser: 22, idSite: 151734, extended: true });
    await s.close();
    expect(sent(s.fake)).toEqual(["GET /users/22/installations?extended=1&idSite=151734"]);
    expect((structured.data.installations as Record<string, unknown>[])[0]).toEqual({
      idSite: 151734,
      name: "35ft Yacht",
      identifier: "d41243cd7c66",
      timezone: "Africa/Casablanca",
      owner: true,
      accessLevel: 0,
      lastSeen: localIsoIn("Africa/Casablanca", Date.UTC(2026, 11, 7, 17, 25, 52)),
      activeAlarms: 0,
      tags: ["No alarm", "demo", "Out for Hire"]
    });
    expect(JSON.stringify(structured)).not.toMatch(/44\.71|Latitude|mqtt47/);
  });

  it("keeps only allowed sites under VRM_ALLOWED_SITES", async () => {
    const s = await session({ VRM_TOKEN: TEST_TOKEN, VRM_ALLOWED_SITES: "219742,722303" });
    s.fake.on("GET", "/users/22/installations", { json: INSTALLATIONS.body });
    const structured = await s.contract("vrm_list_installations", { idUser: 22 });
    await s.close();
    expect(structured.data.count).toBe(2);
    expect((structured.data.installations as { idSite: number }[]).map((site) => site.idSite)).toEqual([
      219742, 722303
    ]);
  });

  it("refuses an idSite outside the allowlist before calling VRM", async () => {
    const s = await session({ VRM_TOKEN: TEST_TOKEN, VRM_ALLOWED_SITES: "1" });
    const { structured } = await s.call("vrm_list_installations", { idUser: 22, idSite: 2 });
    await s.close();
    expect(structured.error.code).toBe("site_not_allowed");
    expect(s.fake.requests).toHaveLength(0);
  });

  it("rejects a non-integer idUser as an input error without calling VRM", async () => {
    const s = await session();
    const { result } = await s.call("vrm_list_installations", { idUser: 1.5 });
    await s.close();
    expectInputError(result, "vrm_list_installations", "idUser: Invalid input: expected int, received number");
    expect(s.fake.requests).toHaveLength(0);
  });
});

describe("vrm_search_user_installations", () => {
  it("searches the token's own user (contract)", async () => {
    const s = await session();
    s.fake.on("GET", "/users/me", { json: ME.body }).on("GET", "/users/22/search", { json: SEARCH.body });
    const structured = await s.contract("vrm_search_user_installations", { query: "  yacht " });
    await s.close();
    expect(sent(s.fake)).toEqual(["GET /users/me", "GET /users/22/search?query=yacht"]);
    expect(structured.data).toEqual({
      query: "yacht",
      count: 2,
      results: [
        { idSite: 151734, identifier: "d41243cd7c66", name: "35ft Yacht" },
        { idSite: 151755, identifier: "102c6bf7d268", name: "50ft Yacht" }
      ]
    });
  });

  it.each([
    ["", "Too small: expected string to have >=1 characters"],
    ["   ", "Too small: expected string to have >=1 characters"],
    ["x".repeat(201), "Too big: expected string to have <=200 characters"]
  ])("rejects query %j before calling VRM", async (query, reason) => {
    const s = await session();
    const { result } = await s.call("vrm_search_user_installations", { idUser: 22, query });
    await s.close();
    expectInputError(result, "vrm_search_user_installations", `query: ${reason}`);
    expect(s.fake.requests).toHaveLength(0);
  });

  it("drops results outside the allowlist", async () => {
    const s = await session({ VRM_TOKEN: TEST_TOKEN, VRM_ALLOWED_SITES: "151755" });
    s.fake.on("GET", "/users/22/search", { json: SEARCH.body });
    const structured = await s.contract("vrm_search_user_installations", { idUser: 22, query: "yacht" });
    await s.close();
    expect((structured.data.results as { idSite: number }[]).map((r) => r.idSite)).toEqual([151755]);
    expect(structured.data.count).toBe(1);
    expect(Object.keys(structured.data).toSorted()).toEqual(["count", "query", "results"]);
  });
});

describe("vrm_capabilities", () => {
  it("reports account, enabled toolsets, rate headroom and per-site rights (contract)", async () => {
    const s = await session();
    s.fake.on("GET", "/users/me", { json: ME.body }).on("GET", "/users/22/installations", { json: EXTENDED.body });
    const structured = await s.contract("vrm_capabilities");
    await s.close();
    expect(sent(s.fake)).toEqual(["GET /users/me", "GET /users/22/installations?extended=1"]);
    expect(structured.data).toMatchObject({
      account: { idUser: 22, name: "Demo User", accessLevel: 0, idAccessToken: null },
      toolsets: ["core", "composites"],
      toolCount: s.tools.length,
      rateHeadroom: 198,
      siteCount: 2,
      sitesTruncated: false
    });
    const permissions = [
      "exact_location",
      "rc_gui_v2",
      "rc_gui_v2_extra_arguments",
      "settings",
      "support_concurrent_firmware_updates",
      "twoway",
      "vebus"
    ];
    expect(structured.data.sites).toEqual([
      { idSite: 151734, name: "35ft Yacht", accessLevel: "monitoring", permissions },
      { idSite: 151755, name: "50ft Yacht", accessLevel: "monitoring", permissions }
    ]);
  });

  it("lists opt-in toolsets that are enabled and honours maxSites", async () => {
    const s = await session({ VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: "core,admin-readonly" });
    s.fake.on("GET", "/users/me", { json: ME.body }).on("GET", "/users/22/installations", { json: INSTALLATIONS.body });
    const structured = await s.contract("vrm_capabilities", { maxSites: 1 });
    await s.close();
    expect(structured.data).toMatchObject({ toolsets: ["core", "admin-readonly"], siteCount: 7, sitesTruncated: true });
    expect(structured.data.sites).toEqual([
      { idSite: 151734, name: "35ft Yacht", accessLevel: "monitoring", permissions: [] }
    ]);
  });

  it.each([
    [0, "Too small: expected number to be >=1"],
    [501, "Too big: expected number to be <=500"],
    [1.5, "Invalid input: expected int, received number"]
  ])("rejects maxSites %j before calling VRM", async (maxSites, reason) => {
    const s = await session();
    const { result } = await s.call("vrm_capabilities", { maxSites });
    await s.close();
    expectInputError(result, "vrm_capabilities", `maxSites: ${reason}`);
    expect(s.fake.requests).toHaveLength(0);
  });
});

/** Every tool and the VRM call that can fail after the user lookup (scripted to succeed). */
const MATRIX = [
  ["vrm_get_user_me", {}, "GET", "/users/me"],
  ["vrm_list_installations", { idUser: 22 }, "GET", "/users/22/installations"],
  ["vrm_search_user_installations", { idUser: 22, query: "x" }, "GET", "/users/22/search"],
  ["vrm_capabilities", {}, "GET", "/users/22/installations"]
] as const;

const FAILURES: readonly [string, FakeReply, Partial<Structured["error"]>][] = [
  ["401", { status: 401, json: { success: false, errors: "Invalid token" } }, { code: "auth", retryable: false }],
  ["403", { status: 403, json: FORBIDDEN.body }, { code: "forbidden", retryable: false }],
  ["404", { status: 404, json: { success: false, errors: "nope" } }, { code: "not_found", retryable: false }],
  [
    "429 + Retry-After",
    { status: 429, json: { success: false }, headers: { "retry-after": "30" } },
    { code: "rate_limited", retryable: true, retryAfterSeconds: 30 }
  ],
  ["503", { status: 503, body: "<html>maintenance</html>" }, { code: "upstream_unavailable", retryable: true }],
  [
    "success:false",
    { json: { success: false, errors: "Something odd" } },
    { code: "api_error", retryable: false, why: "Something odd" }
  ],
  ["wrong shape", { json: { success: true, unexpected: [] } }, { code: "invalid_response", retryable: false }]
];

describe.each(MATRIX)("%s error matrix", (name, args, method, path) => {
  it.each(FAILURES)("maps %s", async (_label, reply, expected) => {
    const s = await session();
    if (path !== "/users/me") s.fake.on("GET", "/users/me", { json: ME.body });
    s.fake.on(method, path, reply);
    const { result, structured } = await s.call(name, args);
    await s.close();
    expect(result.isError).toBe(true);
    expect(structured.error).toMatchObject(expected);
    s.fake.assertNoTokenLeak(result);
  });
});
