/**
 * Installations domain tool tests (device overview, tags): contract against the listed
 * outputSchema, error matrix, site allowlist, token leak.
 */
import { describe, expect, it } from "vitest";
import { connectHttp } from "../../test/support/clients.js";
import { assertMatchesOutputSchema } from "../../test/support/contract.js";
import { loadFixture } from "../../test/support/fixtures.js";
import { registrationHost } from "../../test/support/host.js";
import { TEST_TOKEN, testServer } from "../../test/support/server.js";
import { register } from "./installations.js";
import type { FakeReply } from "../../test/support/fake-vrm.js";
import { structuredOf } from "../../test/support/tool-error.js";

const OVERVIEW = loadFixture("installations", "system-overview");
const TAGS = loadFixture("installations", "tags");
const FORBIDDEN = loadFixture("fleet", "forbidden");

interface Structured {
  data: Record<string, unknown>;
  error: { code: string; retryable: boolean; retryAfterSeconds?: number; nextTool?: string };
}

async function session(env: Record<string, string> = { VRM_TOKEN: TEST_TOKEN }) {
  const server = testServer(env);
  const { client, close } = await connectHttp(server.factory, "modern");
  const { tools } = await client.listTools();
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return { result, structured: structuredOf(result) as Structured };
  };
  const contract = async (name: string, args: Record<string, unknown>) => {
    const out = await call(name, args);
    expect(out.result.isError, JSON.stringify(out.result.content)).toBeUndefined();
    assertMatchesOutputSchema(
      tools.find((tool) => tool.name === name)!,
      structuredOf(out.result)
    );
    server.fake.assertNoTokenLeak(out.result);
    return out.structured;
  };
  return { ...server, call, contract, close };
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

describe("registration", () => {
  it("registers two core tools, both on the new core", () => {
    const host = registrationHost();
    register(host);
    expect(host.queued.map((tool) => [tool.name, tool.toolset])).toEqual([
      ["vrm_get_system_overview", "core"],
      ["vrm_get_installation_tags", "core"]
    ]);
    for (const tool of host.queued) expect(tool.output.shape).not.toHaveProperty("endpoint");
  });
});

describe("vrm_get_system_overview", () => {
  it("lists the 9 demo devices without network details (contract)", async () => {
    const s = await session();
    s.fake.on("GET", "/installations/151734/system-overview", { json: OVERVIEW.body });
    const structured = await s.contract("vrm_get_system_overview", { idSite: 151734 });
    await s.close();
    expect(OVERVIEW.provenance.kind).toBe("demo-live");
    expect(structured.data.idSite).toBe(151734);
    const devices = structured.data.devices as Record<string, unknown>[];
    expect(devices.map((d) => [d.name, d.customName, d.productName, d.firmwareVersion, d.instance])).toEqual([
      ["Gateway", null, "Cerbo GX", "v3.86", null],
      ["VE.Bus System", null, "MultiPlus 12/3000/120-50", "2600482", 257],
      ["Battery Monitor", null, "SmartShunt 500A", "v3.11", 288],
      ["Solar Charger", null, "SmartSolar Charger MPPT 100/50", "v1.57", 256],
      ["Tank", "Fresh water tank", "Tank sensor (Built-in)", null, 20],
      ["Tank", "Diesel tank", "Tank sensor (Built-in)", null, 21],
      ["Temperature sensor", "Freezer", "Generic Temperature Input", null, 24],
      ["Temperature sensor", "Water tank temperature", "Generic Temperature Input", null, 25],
      ["DC System", "DC system", "BMV-712 Smart", "v4.08", 40]
    ]);
    expect(new Set(devices.map((d) => d.lastConnection))).toEqual(new Set(["2026-12-07T17:25:52+00:00"]));
    expect(Object.keys(devices[0] ?? {}).toSorted()).toEqual([
      "customName",
      "firmwareVersion",
      "instance",
      "lastConnection",
      "name",
      "productName"
    ]);
    expect(JSON.stringify(structured)).not.toMatch(/10\.230\.13\.130|3\.74\.173\.22|20648|remoteSupport|vnc/i);
  });

  it("refuses a site outside VRM_ALLOWED_SITES before calling VRM", async () => {
    const s = await session({ VRM_TOKEN: TEST_TOKEN, VRM_ALLOWED_SITES: "1" });
    const { structured } = await s.call("vrm_get_system_overview", { idSite: 151734 });
    await s.close();
    expect(structured.error).toMatchObject({ code: "site_not_allowed", retryable: false });
    expect(s.fake.requests).toHaveLength(0);
  });

  it.each([
    ["151734", "Invalid input: expected number, received string"],
    [0, "Too small: expected number to be >0"],
    [-1, "Too small: expected number to be >0"],
    [1.5, "Invalid input: expected int, received number"]
  ])("rejects idSite %j as an input error", async (idSite, reason) => {
    const s = await session();
    const { result } = await s.call("vrm_get_system_overview", { idSite });
    await s.close();
    expectInputError(result, "vrm_get_system_overview", `idSite: ${reason}`);
    expect(s.fake.requests).toHaveLength(0);
  });
});

describe("vrm_get_installation_tags", () => {
  it("flattens the tags with their source (contract)", async () => {
    const s = await session();
    s.fake.on("GET", "/installations/7/tags", { json: TAGS.body });
    const structured = await s.contract("vrm_get_installation_tags", { idSite: 7 });
    await s.close();
    expect(TAGS.provenance.kind).toBe("spec-example");
    expect(structured.data).toEqual({
      idSite: 7,
      tags: [
        { name: "No alarm", source: "predefined" },
        { name: "foo", source: "group" },
        { name: "bar", source: "team" },
        { name: "baz", source: "user" }
      ]
    });
  });

  it("passes the source filter", async () => {
    const s = await session();
    s.fake.on("GET", "/installations/7/tags", { json: { success: true, tags: { user: ["baz"] } } });
    const structured = await s.contract("vrm_get_installation_tags", { idSite: 7, source: "user" });
    await s.close();
    expect(s.fake.requests.map((r) => `${r.path}?${r.query.toString()}`)).toEqual([
      "/installations/7/tags?filter=user"
    ]);
    expect(structured.data).toEqual({ idSite: 7, tags: [{ name: "baz", source: "user" }] });
  });

  it("rejects an unknown source", async () => {
    const s = await session();
    const { result } = await s.call("vrm_get_installation_tags", { idSite: 7, source: "everyone" });
    await s.close();
    expectInputError(
      result,
      "vrm_get_installation_tags",
      'source: Invalid option: expected one of "user"|"team"|"group"|"predefined"'
    );
    expect(s.fake.requests).toHaveLength(0);
  });
});

const MATRIX = [
  ["vrm_get_system_overview", "/installations/5/system-overview"],
  ["vrm_get_installation_tags", "/installations/5/tags"]
] as const;

const FAILURES: readonly [string, FakeReply, Partial<Structured["error"]>][] = [
  ["401", { status: 401, json: { success: false } }, { code: "auth", retryable: false }],
  [
    "403",
    { status: 403, json: FORBIDDEN.body },
    { code: "forbidden", retryable: false, nextTool: "vrm_list_installations" }
  ],
  ["404", { status: 404, json: { success: false } }, { code: "not_found", retryable: false }],
  [
    "429",
    { status: 429, json: {}, headers: { "retry-after": "45" } },
    { code: "rate_limited", retryable: true, retryAfterSeconds: 45 }
  ],
  ["500", { status: 500, json: { success: false } }, { code: "upstream_unavailable", retryable: true }],
  ["success:false", { json: { success: false, errors: "x" } }, { code: "api_error", retryable: false }],
  ["wrong shape", { json: { success: true, records: null, tags: [] } }, { code: "invalid_response", retryable: false }]
];

describe.each(MATRIX)("%s error matrix", (name, path) => {
  it.each(FAILURES)("maps %s", async (_label, reply, expected) => {
    const s = await session();
    s.fake.on("GET", path, reply);
    const { result, structured } = await s.call(name, { idSite: 5 });
    await s.close();
    expect(result.isError).toBe(true);
    expect(structured.error).toMatchObject(expected);
    s.fake.assertNoTokenLeak(result);
  });
});
