/**
 * Fleet-admin tool tests (toolset admin-readonly): opt-in only, contract against the listed
 * outputSchema, PII masking by default, secrets never returned, location withheld, site
 * allowlist policies, error matrix and token leaks.
 */
import { describe, expect, it } from "vitest";
import { connectHttp } from "../../test/support/clients.js";
import { assertMatchesOutputSchema } from "../../test/support/contract.js";
import { loadFixture } from "../../test/support/fixtures.js";
import { registrationHost } from "../../test/support/host.js";
import { TEST_TOKEN, testServer } from "../../test/support/server.js";
import { register } from "./fleet.js";
import type { FakeReply } from "../../test/support/fake-vrm.js";
import { structuredOf } from "../../test/support/tool-error.js";

const ME = loadFixture("users", "me");
const FORBIDDEN = loadFixture("fleet", "forbidden");
const body = (name: string) => loadFixture("fleet", name).body;
const ADMIN = { VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: "core,admin-readonly" };
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;

interface Structured {
  data: Record<string, unknown>;
  error: {
    code: string;
    retryable: boolean;
    retryAfterSeconds?: number;
    nextTool?: string;
    hint: string;
    why?: string;
  };
}

async function session(env: Record<string, string> = ADMIN) {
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

const NAMES = [
  "vrm_list_installation_users",
  "vrm_list_user_invites",
  "vrm_list_groups",
  "vrm_list_access_tokens",
  "vrm_search_installations_by_attribute"
];

describe("registration and opt-in", () => {
  it("registers five admin-readonly tools, then the two fleet tools", () => {
    const host = registrationHost();
    register(host);
    expect(host.queued.map((tool) => [tool.name, tool.toolset])).toEqual([
      ...NAMES.map((name) => [name, "admin-readonly"]),
      ["vrm_fleet_alarm_summary", "fleet"],
      ["vrm_fleet_soc_overview", "fleet"]
    ]);
  });

  it("is not listed by default or by VRM_TOOLSETS=all", async () => {
    for (const env of [{ VRM_TOKEN: TEST_TOKEN }, { VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: "all" }]) {
      const s = await session(env);
      await s.close();
      expect(s.tools.map((tool) => tool.name).filter((name) => NAMES.includes(name))).toEqual([]);
    }
  });

  it("is listed when named", async () => {
    const s = await session();
    await s.close();
    expect(
      s.tools
        .map((tool) => tool.name)
        .filter((name) => NAMES.includes(name))
        .toSorted()
    ).toEqual(NAMES.toSorted());
  });
});

describe("vrm_list_installation_users", () => {
  it("lists access with names and emails masked (contract)", async () => {
    const s = await session();
    s.fake.on("GET", "/installations/151734/users", { json: body("installation-users") });
    const structured = await s.contract("vrm_list_installation_users", { idSite: 151734 });
    await s.close();
    expect(structured.data).toEqual({
      idSite: 151734,
      timeZone: "UTC",
      people: [
        {
          kind: "user",
          id: 1234,
          name: "A***",
          email: "a***@example.com",
          accessLevel: "full_control",
          invitedAt: null
        },
        {
          kind: "invite",
          id: 42,
          name: "N*** U***",
          email: "n***@example.com",
          accessLevel: "monitoring",
          invitedAt: "2023-10-27T14:01:20+00:00"
        },
        { kind: "request", id: 5678, name: "P*** U***", email: "p***@example.com", accessLevel: null, invitedAt: null }
      ],
      groups: [
        { kind: "team", id: 10, name: "Operations Team", accessLevel: "monitoring", adminName: null },
        { kind: "site_group", id: 3, name: "Fleet A", accessLevel: null, adminName: "A***" }
      ]
    });
    expect(JSON.stringify(structured)).not.toMatch(EMAIL);
    expect(JSON.stringify(structured)).not.toMatch(/Andrew|Pending User|New User/);
  });

  it("shows them with VRM_EXPOSE_PII=1", async () => {
    const s = await session({ ...ADMIN, VRM_EXPOSE_PII: "1" });
    s.fake.on("GET", "/installations/151734/users", { json: body("installation-users") });
    const structured = await s.contract("vrm_list_installation_users", { idSite: 151734 });
    await s.close();
    const data = structured.data as { people: { name: string; email: string }[]; groups: { adminName: string }[] };
    expect(data.people.map((person) => [person.name, person.email])).toEqual([
      ["Andrew", "andrew@example.com"],
      ["New User", "newuser@example.com"],
      ["Pending User", "pending@example.com"]
    ]);
    expect(data.groups[1]?.adminName).toBe("Andrew");
  });

  it("refuses a site outside VRM_ALLOWED_SITES", async () => {
    const s = await session({ ...ADMIN, VRM_ALLOWED_SITES: "1" });
    const { structured } = await s.call("vrm_list_installation_users", { idSite: 151734 });
    await s.close();
    expect(structured.error.code).toBe("site_not_allowed");
    expect(s.fake.requests).toHaveLength(0);
  });
});

describe("vrm_list_user_invites", () => {
  it("maps the live demo reply for the token's own user (contract)", async () => {
    const s = await session();
    s.fake.on("GET", "/users/me", { json: ME.body }).on("GET", "/users/22/invites", { json: body("invites-demo") });
    const structured = await s.contract("vrm_list_user_invites");
    await s.close();
    expect(structured.data).toEqual({
      idUser: 22,
      timeZone: "UTC",
      items: [],
      incomingTransfers: 0,
      transferOutcomes: 0
    });
  });

  it("never returns invite keys or messages by default", async () => {
    const s = await session();
    s.fake.on("GET", "/users/22/invites", { json: body("invites") });
    const structured = await s.contract("vrm_list_user_invites", { idUser: 22 });
    await s.close();
    expect(JSON.stringify(structured)).not.toMatch(/abcdef123344|inviteKey|Welcome|John Doe|Jane Doe/);
    const invite = { person: "J*** D***", message: null, at: "2025-07-09T07:29:51+00:00" };
    expect(structured.data).toEqual({
      idUser: 22,
      timeZone: "UTC",
      items: [
        { kind: "site_group_invite", id: 1234, name: "Installation Group 1", idUser: null, ...invite },
        { kind: "team_invite", id: 1234, name: "Team 1", idUser: null, ...invite },
        { kind: "team_join_request", id: 1234, name: "Team 1", idUser: 5678, ...invite },
        { kind: "site_access_request", id: 4321, name: "Main Site", idUser: 5678, ...invite }
      ],
      incomingTransfers: 0,
      transferOutcomes: 0
    });
  });

  it("is refused under VRM_ALLOWED_SITES", async () => {
    const s = await session({ ...ADMIN, VRM_ALLOWED_SITES: "1" });
    const { structured } = await s.call("vrm_list_user_invites", { idUser: 22 });
    await s.close();
    expect(structured.error.code).toBe("site_not_allowed");
    expect(s.fake.requests).toHaveLength(0);
  });
});

describe("vrm_list_groups", () => {
  it("lists teams and installation groups (contract)", async () => {
    const s = await session();
    s.fake.on("GET", "/users/22/groups-overview", { json: body("groups-overview") });
    const structured = await s.contract("vrm_list_groups", { idUser: 22 });
    await s.close();
    expect(structured.data).toEqual({
      idUser: 22,
      groups: [
        {
          kind: "team",
          id: 42,
          name: "Installers BV",
          role: "admin",
          siteIds: [101, 102],
          memberCount: 4,
          viaTeamIds: []
        },
        {
          kind: "installation_group",
          id: 123,
          name: "Boats NL",
          role: "member",
          siteIds: [205, 310],
          // directUserCount 2 + teamUserCount 5
          memberCount: 7,
          viaTeamIds: [42]
        }
      ]
    });
  });

  it("is refused under VRM_ALLOWED_SITES", async () => {
    const s = await session({ ...ADMIN, VRM_ALLOWED_SITES: "101" });
    const { structured } = await s.call("vrm_list_groups", { idUser: 22 });
    await s.close();
    expect(structured.error.code).toBe("site_not_allowed");
    expect(s.fake.requests).toHaveLength(0);
  });
});

describe("vrm_list_access_tokens", () => {
  it("lists token metadata, marks the one in use and never a token value (contract)", async () => {
    const s = await session();
    const me = { success: true, user: { id: 22, name: "Demo User", idAccessToken: 1002 } };
    const tokens = body("access-tokens") as { tokens: Record<string, unknown>[] };
    const withSecret = {
      ...tokens,
      tokens: tokens.tokens.map((token) => ({ ...token, token: "LEAKED-SECRET-VALUE" }))
    };
    s.fake.on("GET", "/users/me", { json: me }).on("GET", "/users/22/accesstokens", { json: withSecret });
    const structured = await s.contract("vrm_list_access_tokens");
    await s.close();
    expect(structured.data).toEqual({
      idUser: 22,
      timeZone: "UTC",
      tokens: [
        {
          id: 1001,
          name: "Home Assistant",
          scope: "all",
          createdAt: "2025-01-01T00:00:00+00:00",
          expiresAt: null,
          inUse: false
        },
        {
          id: 1002,
          name: "MCP server",
          scope: "all",
          createdAt: "2025-12-01T00:00:00+00:00",
          expiresAt: "2026-12-01T00:00:00+00:00",
          inUse: true
        }
      ]
    });
    expect(JSON.stringify(structured)).not.toContain("LEAKED-SECRET-VALUE");
  });

  it("explains the demo account's 403 and points at vrm_capabilities", async () => {
    const s = await session({ ...ADMIN, VRM_DEMO: "1", VRM_TOKEN: "" });
    s.fake
      .withDemoLogin()
      .on("GET", "/users/me", { json: ME.body })
      .on("GET", "/users/22/accesstokens", { status: 403, json: FORBIDDEN.body });
    const { result, structured } = await s.call("vrm_list_access_tokens");
    await s.close();
    expect(structured.error).toMatchObject({ code: "forbidden", nextTool: "vrm_capabilities" });
    expect(structured.error.hint).toMatch(/admin right/);
    s.fake.assertNoTokenLeak(result);
  });
});

describe("vrm_search_installations_by_attribute", () => {
  it("returns matching sites with values and hides location (contract)", async () => {
    const s = await session();
    s.fake.on("GET", "/installation-data-attributes", { json: body("installation-data-attributes") });
    const structured = await s.contract("vrm_search_installations_by_attribute", { query: "bs>=50" });
    await s.close();
    expect(s.fake.requests[0]?.query.toString()).toBe("query=bs%3E%3D50&page=1&count=100");
    expect(structured.data).toEqual({
      query: "bs>=50",
      timeZone: "UTC",
      page: 1,
      count: 2,
      formats: { bs: "%.1F %%", lt: "%.5F LAT", lg: "%.5F LNG" },
      withheldCodes: ["lg", "lt"],
      sites: [
        { idSite: 151734, name: "35ft Yacht", lastSeenAt: "2026-12-07T17:25:52+00:00", values: { bs: 87.5 } },
        { idSite: 219742, name: "ESS System", lastSeenAt: "2026-12-07T17:25:00+00:00", values: { bs: "52.0" } }
      ]
    });
    expect(JSON.stringify(structured)).not.toMatch(/44\.71|-2\.109/);
  });

  it("refuses a query outside the strict grammar before calling VRM", async () => {
    const s = await session({ ...ADMIN, VRM_LOCATION_PRECISION: "exact" });
    const { structured } = await s.call("vrm_search_installations_by_attribute", { query: "bs>1 OR (lt>44)" });
    await s.close();
    expect(structured.error).toMatchObject({
      code: "bad_request",
      message: "The query is not in the supported syntax"
    });
    expect(s.fake.requests).toHaveLength(0);
  });

  it("refuses the result when VRM says a queried code is a position", async () => {
    const s = await session();
    s.fake.on("GET", "/installation-data-attributes", {
      json: {
        success: true,
        records: [{ idSite: 1, value_gy1: 44.7 }],
        attributes: [{ idDataAttribute: 9, code: "gy1", dataType: "float", formatWithUnit: "%.5F LAT" }]
      }
    });
    const { result, structured } = await s.call("vrm_search_installations_by_attribute", { query: "gy1>44" });
    await s.close();
    expect(structured.error).toMatchObject({
      code: "bad_request",
      why: "gy1 is a location attribute; VRM_LOCATION_PRECISION is none"
    });
    expect(JSON.stringify(result)).not.toContain("44.7");
  });

  it("under VRM_ALLOWED_SITES no count exceeds the sites returned (VRM's num_records is never echoed)", async () => {
    const s = await session({ ...ADMIN, VRM_ALLOWED_SITES: "219742" });
    const fixture = body("installation-data-attributes") as Record<string, unknown>;
    s.fake.on("GET", "/installation-data-attributes", { json: { ...fixture, num_records: 4321 } });
    const structured = await s.contract("vrm_search_installations_by_attribute", { query: "bs" });
    await s.close();
    const sites = structured.data.sites as unknown[];
    expect(sites).toHaveLength(1);
    const numbers = Object.entries(structured.data).filter(([, value]) => typeof value === "number");
    expect(numbers).toEqual([
      ["page", 1],
      ["count", 1]
    ]);
    expect(JSON.stringify(structured)).not.toContain("4321");
  });

  it("refuses a location condition unless VRM_LOCATION_PRECISION=exact", async () => {
    const s = await session();
    const { structured } = await s.call("vrm_search_installations_by_attribute", { query: "lt>44,bs>1" });
    await s.close();
    expect(structured.error).toMatchObject({
      code: "bad_request",
      why: "lt is a location attribute; VRM_LOCATION_PRECISION is none"
    });
    expect(s.fake.requests).toHaveLength(0);
  });

  it("allows and shows location with VRM_LOCATION_PRECISION=exact", async () => {
    const s = await session({ ...ADMIN, VRM_LOCATION_PRECISION: "exact" });
    s.fake.on("GET", "/installation-data-attributes", { json: body("installation-data-attributes") });
    const structured = await s.contract("vrm_search_installations_by_attribute", { query: "lt>44", page: 2, count: 5 });
    await s.close();
    expect(s.fake.requests[0]?.query.toString()).toBe("query=lt%3E44&page=2&count=5");
    expect((structured.data.sites as { values: unknown }[])[0]?.values).toEqual({
      bs: 87.5,
      lt: 44.7155,
      lg: -2.10938
    });
  });

  it("filters sites to VRM_ALLOWED_SITES", async () => {
    const s = await session({ ...ADMIN, VRM_ALLOWED_SITES: "219742" });
    s.fake.on("GET", "/installation-data-attributes", { json: body("installation-data-attributes") });
    const structured = await s.contract("vrm_search_installations_by_attribute", { query: "bs" });
    await s.close();
    expect((structured.data.sites as { idSite: number }[]).map((site) => site.idSite)).toEqual([219742]);
  });

  it.each([
    [{ query: "" }, "query"],
    [{ query: "bs", count: 1001 }, "count"],
    [{ query: "bs", page: 0 }, "page"]
  ])("rejects %j at the input schema, naming %s", async (args, field) => {
    const s = await session();
    const { result } = await s.call("vrm_search_installations_by_attribute", args);
    await s.close();
    expect(result.isError).toBe(true);
    expect(structuredOf(result)).toBeUndefined();
    expect((result.content as { text: string }[])[0]?.text).toMatch(
      new RegExp(
        `^Input validation error: Invalid arguments for tool vrm_search_installations_by_attribute: ${field}: `
      )
    );
    expect(s.fake.requests).toHaveLength(0);
  });
});

const MATRIX = [
  ["vrm_list_installation_users", { idSite: 5 }, "/installations/5/users"],
  ["vrm_list_user_invites", { idUser: 22 }, "/users/22/invites"],
  ["vrm_list_groups", { idUser: 22 }, "/users/22/groups-overview"],
  ["vrm_list_access_tokens", {}, "/users/22/accesstokens"],
  ["vrm_search_installations_by_attribute", { query: "bs" }, "/installation-data-attributes"]
] as const;

const FAILURES: readonly [string, FakeReply, Partial<Structured["error"]>][] = [
  ["401", { status: 401, json: { success: false } }, { code: "auth", retryable: false }],
  ["403", { status: 403, json: FORBIDDEN.body }, { code: "forbidden", retryable: false, nextTool: "vrm_capabilities" }],
  ["404", { status: 404, json: { success: false } }, { code: "not_found", retryable: false }],
  [
    "429",
    { status: 429, json: {}, headers: { "retry-after": "20" } },
    { code: "rate_limited", retryable: true, retryAfterSeconds: 20 }
  ],
  ["502", { status: 502, body: "<html>bad gateway</html>" }, { code: "upstream_unavailable", retryable: true }],
  ["success:false", { json: { success: false, errors: "x" } }, { code: "api_error", retryable: false, why: "x" }],
  [
    "wrong shape",
    { json: { success: true, users: "x", data: 1, teams: 1, tokens: 1, records: 1 } },
    { code: "invalid_response", retryable: false }
  ]
];

describe.each(MATRIX)("%s error matrix", (name, args, path) => {
  it.each(FAILURES)("maps %s", async (_label, reply, expected) => {
    const s = await session();
    s.fake.on("GET", "/users/me", { json: ME.body }).on("GET", path, reply);
    const { result, structured } = await s.call(name, args);
    await s.close();
    expect(result.isError).toBe(true);
    expect(structured.error).toMatchObject(expected);
    s.fake.assertNoTokenLeak(result);
  });
});
