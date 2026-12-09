/**
 * Resources, prompts and completions through real SDK clients: the modern (2026-07-28) and legacy
 * (2025-11-25) eras over HTTP and stdio, against the product server factory and the fake VRM.
 * Every JSON body is checked with Ajv against the JSON Schema of its zod schema, and every output
 * is checked for the token.
 */
import { ProtocolError } from "@modelcontextprotocol/client";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { connect } from "../../test/support/clients.js";
import { loadFixture } from "../../test/support/fixtures.js";
import { TEST_TOKEN, testServer } from "../../test/support/server.js";
import { LIST_CACHE_HINTS } from "./index.js";
import { PROMPTS } from "./prompts.js";
import { RESOURCES, SITE_CARD_SCHEMA, SITE_CARD_TEMPLATE } from "./resources.js";
import type { Era, TestTransport } from "../../test/support/clients.js";
import type { FakeReply } from "../../test/support/fake-vrm.js";
import type { Client } from "@modelcontextprotocol/client";

const ME = loadFixture("users", "me");
const EXTENDED = loadFixture("users", "installations-extended");
const PLAIN = loadFixture("users", "installations");
const ATTRIBUTES = loadFixture("diagnostics", "data-attributes");
const SITE = 151734;
const OTHER_SITE = 151755;
const ALL = "all,widgets,location,admin-readonly";

const ajv = new Ajv2020({ strict: false, allErrors: true });
function assertJsonMatches(schema: z.ZodType, text: string): unknown {
  const value: unknown = JSON.parse(text);
  const validate = ajv.compile(z.toJSONSchema(schema, { target: "draft-2020-12", io: "output" }));
  expect(validate(value), ajv.errorsText(validate.errors)).toBe(true);
  return value;
}

interface Options {
  readonly era?: Era;
  readonly transport?: TestTransport;
  readonly env?: Record<string, string>;
  readonly attributes?: FakeReply;
}

async function session(options: Options = {}) {
  const server = testServer(options.env ?? { VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: ALL });
  server.fake.on("GET", "/users/me", { json: ME.body });
  server.fake.on("GET", "/users/22/installations", (request) => ({
    json: request.query.get("extended") === "1" ? EXTENDED.body : PLAIN.body
  }));
  server.fake.on("GET", "/data-attributes", options.attributes ?? { json: ATTRIBUTES.body });
  const { client, close } = await connect(server.factory, options.era ?? "modern", options.transport ?? "http");
  return { ...server, client, close };
}

const textOf = async (client: Client, uri: string): Promise<string> => {
  const result = await client.readResource({ uri });
  expect(result.contents).toHaveLength(1);
  expect(result.contents[0]).toMatchObject({ uri, mimeType: "application/json" });
  return (result.contents[0] as { text: string }).text;
};

async function protocolError(promise: Promise<unknown>): Promise<ProtocolError> {
  const error = await promise.then(
    () => undefined,
    (reason: unknown) => reason
  );
  expect(error).toBeInstanceOf(ProtocolError);
  return error as ProtocolError;
}

const MATRIX: [Era, TestTransport][] = [
  ["modern", "http"],
  ["modern", "stdio"],
  ["legacy", "http"],
  ["legacy", "stdio"]
];

describe.each(MATRIX)("%s client over %s", (era, transport) => {
  it("advertises resources, prompts and completions without listChanged or subscribe", async () => {
    const s = await session({ era, transport });
    expect(s.client.getServerCapabilities()).toMatchObject({
      resources: { listChanged: false },
      prompts: { listChanged: false },
      completions: {}
    });
    expect(s.client.getServerCapabilities()?.resources).not.toHaveProperty("subscribe");
    await s.close();
  });

  it("lists the four references and the site card template", async () => {
    const s = await session({ era, transport });
    const { resources } = await s.client.listResources();
    expect(resources.map((resource) => resource.uri)).toEqual(RESOURCES.map((resource) => resource.uri));
    for (const resource of resources) expect(resource.mimeType).toBe("application/json");
    const { resourceTemplates } = await s.client.listResourceTemplates();
    expect(resourceTemplates).toEqual([
      expect.objectContaining({
        name: "site-card",
        uriTemplate: SITE_CARD_TEMPLATE,
        mimeType: "application/json",
        annotations: { audience: ["user", "assistant"], priority: 0.8 }
      })
    ]);
    await s.close();
  });

  it("reads every resource as JSON that matches its schema, without the token", async () => {
    const s = await session({ era, transport });
    for (const resource of RESOURCES) {
      const text = await textOf(s.client, resource.uri);
      assertJsonMatches(resource.schema, text);
      s.fake.assertNoTokenLeak(text);
    }
    const card = assertJsonMatches(SITE_CARD_SCHEMA, await textOf(s.client, `vrm://installations/${SITE}`));
    expect(card).toMatchObject({ data: { idSite: SITE, name: "35ft Yacht" }, meta: { demo: false } });
    s.fake.assertNoTokenLeak(card);
    await s.close();
  });

  it("lists the five prompts and renders one", async () => {
    const s = await session({ era, transport });
    const { prompts } = await s.client.listPrompts();
    expect(prompts.map((prompt) => prompt.name)).toEqual(PROMPTS.map((prompt) => prompt.name));
    const result = await s.client.getPrompt({ name: "vrm_fault_triage", arguments: { idSite: String(SITE) } });
    s.fake.assertNoTokenLeak(result);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0]?.content).toMatchObject({ type: "text" });
    expect((result.messages[0]?.content as { text: string }).text).toContain(
      `1. vrm_get_alarm_log {"idSite":${SITE},"start":`
    );
    await s.close();
  });

  it("completes idSite for prompts and the template, and enum arguments", async () => {
    const s = await session({ era, transport });
    const complete = async (ref: Parameters<Client["complete"]>[0]["ref"], name: string, value: string) => {
      const result = await s.client.complete({ ref, argument: { name, value } });
      s.fake.assertNoTokenLeak(result);
      return result.completion.values;
    };
    const prompt = { type: "ref/prompt" as const, name: "vrm_energy_report" };
    expect(await complete(prompt, "idSite", "1517")).toEqual([String(SITE), String(OTHER_SITE)]);
    expect(await complete(prompt, "preset", "this")).toEqual(["thisMonth"]);
    expect(await complete(prompt, "type", "gen")).toEqual(["generator", "generator-runtime"]);
    const template = { type: "ref/resource" as const, uri: SITE_CARD_TEMPLATE };
    expect(await complete(template, "idSite", "15175")).toEqual([String(OTHER_SITE)]);
    await s.close();
  });
});

describe("idSite completion size", () => {
  it("sends at most 100 values and reports the total", async () => {
    const s = testServer({ VRM_TOKEN: TEST_TOKEN });
    const records = Array.from({ length: 150 }, (_, i) => ({ idSite: 1000 + i, name: `Site ${i}` }));
    s.fake.on("GET", "/users/me", { json: ME.body });
    s.fake.on("GET", "/users/22/installations", { json: { success: true, records } });
    const { client, close } = await connect(s.factory, "modern", "http");
    const { completion } = await client.complete({
      ref: { type: "ref/resource", uri: SITE_CARD_TEMPLATE },
      argument: { name: "idSite", value: "1" }
    });
    expect(completion.values).toHaveLength(100);
    expect(completion.values[0]).toBe("1000");
    expect([completion.total, completion.hasMore]).toEqual([150, true]);
    await close();
  });
});

describe("cache hints (2026-07-28 only)", () => {
  it("sends ttlMs and cacheScope on list and read results to modern clients", async () => {
    const s = await session();
    const lists = {
      "resources/list": await s.client.listResources(),
      "resources/templates/list": await s.client.listResourceTemplates(),
      "prompts/list": await s.client.listPrompts()
    };
    for (const [method, result] of Object.entries(lists)) {
      expect(result, method).toMatchObject(LIST_CACHE_HINTS[method as keyof typeof LIST_CACHE_HINTS]);
    }
    for (const resource of RESOURCES) {
      expect(await s.client.readResource({ uri: resource.uri })).toMatchObject(resource.cacheHint);
    }
    expect(await s.client.readResource({ uri: `vrm://installations/${SITE}` })).toMatchObject({
      ttlMs: 120_000,
      cacheScope: "private"
    });
    await s.close();
  });

  it("leaves legacy results without cache fields", async () => {
    const s = await session({ era: "legacy" });
    expect(await s.client.listResources()).not.toHaveProperty("ttlMs");
    expect(await s.client.readResource({ uri: "vrm://reference/stats" })).not.toHaveProperty("cacheScope");
    await s.close();
  });
});

describe("site card", () => {
  it("returns the card with data age and the enabled site tools", async () => {
    const s = await session({ env: { VRM_TOKEN: TEST_TOKEN } });
    const lastSeen = Date.parse("2026-12-07T17:25:52.000Z");
    s.clock.current = lastSeen + 1800_000;
    const fresh = JSON.parse(await textOf(s.client, `vrm://installations/${SITE}`)) as {
      data: Record<string, unknown>;
      meta: Record<string, unknown>;
    };
    expect(fresh.data).toMatchObject({ ageS: 1800, stale: false, staleAfterS: 1800, activeAlarms: 0 });
    const { tools } = await s.client.listTools();
    const siteTools = tools
      .filter((tool) => Object.hasOwn(tool.inputSchema.properties ?? {}, "idSite"))
      .map((tool) => tool.name)
      .toSorted();
    expect(siteTools).toContain("vrm_get_system_overview");
    expect(fresh.data.tools).toEqual(siteTools);
    expect(fresh.meta).toEqual({ demo: false, asOf: "2026-12-07T17:55:52.000Z", stale: false, cached: false });
    const sent = s.fake.requests.map((request) => `${request.path}?${request.query.toString()}`);
    expect(sent).toEqual(["/users/me?", `/users/22/installations?extended=1&idSite=${SITE}`]);
    await s.close();
  });

  it("flags a site with no data for more than 30 minutes as stale", async () => {
    const s = await session();
    s.clock.current = Date.parse("2026-12-07T17:25:52.000Z") + 1801_000;
    const card = JSON.parse(await textOf(s.client, `vrm://installations/${SITE}`)) as { data: unknown };
    expect(card.data).toMatchObject({ ageS: 1801, stale: true });
    await s.close();
  });

  it("answers resource-not-found (-32602 with the uri) for a site the token cannot see", async () => {
    const s = await session();
    const error = await protocolError(s.client.readResource({ uri: "vrm://installations/999" }));
    expect(error.code).toBe(-32602);
    expect(error.data).toEqual({ uri: "vrm://installations/999" });
    await s.close();
  });

  it("refuses ids that are not site ids before calling VRM", async () => {
    const s = await session();
    const error = await protocolError(s.client.readResource({ uri: "vrm://installations/12a" }));
    expect([error.code, (error.data as { code: string }).code]).toEqual([-32602, "bad_request"]);
    expect(s.fake.requests).toEqual([]);
    await s.close();
  });
});

describe("VRM_ALLOWED_SITES", () => {
  const env = { VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: ALL, VRM_ALLOWED_SITES: String(SITE) };

  it("refuses a foreign site card with site_not_allowed and sends nothing to VRM", async () => {
    const s = await session({ env });
    const error = await protocolError(s.client.readResource({ uri: `vrm://installations/${OTHER_SITE}` }));
    expect(error.code).toBe(-32602);
    expect(error.data).toEqual({
      code: "site_not_allowed",
      retryable: false,
      hint: "The operator restricted this server to specific sites. Use one of the allowed site ids."
    });
    expect(error.message).toContain(`${OTHER_SITE} is not an allowed site id`);
    expect(s.fake.requests).toEqual([]);
    expect(await textOf(s.client, `vrm://installations/${SITE}`)).toContain(`"idSite":${SITE}`);
    await s.close();
  });

  it("refuses a prompt for a foreign site", async () => {
    const s = await session({ env });
    for (const prompt of PROMPTS.filter((item) => item.name !== "vrm_fleet_soc_overview")) {
      const error = await protocolError(
        s.client.getPrompt({ name: prompt.name, arguments: { idSite: String(OTHER_SITE) } })
      );
      expect([prompt.name, error.code, (error.data as { code: string }).code]).toEqual([
        prompt.name,
        -32602,
        "site_not_allowed"
      ]);
    }
    await s.close();
  });

  it("completes only allowed sites", async () => {
    const s = await session({ env });
    const { completion } = await s.client.complete({
      ref: { type: "ref/resource", uri: SITE_CARD_TEMPLATE },
      argument: { name: "idSite", value: "" }
    });
    expect(completion.values).toEqual([String(SITE)]);
    await s.close();
  });
});

describe("errors from VRM", () => {
  it("maps 403 on the attribute catalogue to -32603 with code forbidden", async () => {
    const s = await session({ attributes: { status: 403, json: { success: false, errors: "Forbidden" } } });
    const error = await protocolError(s.client.readResource({ uri: "vrm://reference/attribute-codes" }));
    expect([error.code, error.data]).toMatchObject([-32603, { code: "forbidden", retryable: false }]);
    s.fake.assertNoTokenLeak({ message: error.message, data: error.data });
    expect(s.logs.join("\n")).toContain('"code":"forbidden"');
    await s.close();
  });

  it("passes retryAfterSeconds on 429", async () => {
    const s = await session({
      attributes: { status: 429, headers: { "retry-after": "7" }, json: { success: false } }
    });
    const error = await protocolError(s.client.readResource({ uri: "vrm://reference/attribute-codes" }));
    expect(error.data).toMatchObject({ code: "rate_limited", retryable: true, retryAfterSeconds: 7 });
    await s.close();
  });

  it("returns no idSite suggestions (not an error) when VRM rejects the token", async () => {
    const s = testServer({ VRM_TOKEN: TEST_TOKEN });
    s.fake.on("GET", "/users/me", { status: 401, json: { success: false, errors: "Invalid token" } });
    const { client, close } = await connect(s.factory, "modern", "http");
    const { completion } = await client.complete({
      ref: { type: "ref/prompt", name: "vrm_daily_health_check" },
      argument: { name: "idSite", value: "1" }
    });
    expect(completion.values).toEqual([]);
    expect(s.logs.join("\n")).toContain("idSite completion failed");
    await close();
  });
});

describe("prompt arguments", () => {
  it("rejects arguments outside their range or format with -32602", async () => {
    const s = await session();
    const bad: [string, Record<string, string>][] = [
      ["vrm_daily_health_check", { idSite: "abc" }],
      ["vrm_daily_health_check", { idSite: "1", staleMinutes: "4" }],
      ["vrm_fault_triage", { idSite: "1", days: "32" }],
      ["vrm_energy_report", { idSite: "1", preset: "lastYear" }],
      ["vrm_energy_report", { idSite: "1", type: "custom" }],
      ["vrm_fleet_soc_overview", { maxSites: "0" }],
      ["vrm_dess_plan_explainer", {}]
    ];
    for (const [name, args] of bad) {
      const error = await protocolError(s.client.getPrompt({ name, arguments: args }));
      expect([name, args, error.code]).toEqual([name, args, -32602]);
    }
    await s.close();
  });
});
