/**
 * The dual-era matrix: every protocol era (2026-07-28 modern, 2025-11-25 legacy, 2025-06-18
 * legacy) over both transports (stateless HTTP handler, stdio), against the real server factory
 * and the fake VRM.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadFixture } from "./support/fixtures.js";
import { ERAS, EXPECTED_PROTOCOL, TRANSPORTS, connect } from "./support/clients.js";
import { assertMatchesOutputSchema } from "./support/contract.js";
import { TEST_TOKEN, testServer } from "./support/server.js";
import { ALL_TOOLSETS_ENV, allDefinitions, readDefinitions } from "./support/catalog.js";
import { happyArgs, scriptAllRoutes } from "./support-matrix/happy-paths.js";
import type { Connected } from "./support/clients.js";
import type { Tool } from "@modelcontextprotocol/client";
import { structuredOf } from "./support/tool-error.js";

const ME = loadFixture("users", "me");
const INSTALLATIONS = {
  success: true,
  records: [{ idSite: 151734, name: "35ft Yacht", timezone: "Africa/Casablanca" }]
};

describe.each(TRANSPORTS)("%s transport", (transport) => {
  describe.each(ERAS)("%s client", (era) => {
    it("negotiates the expected protocol and lists the default tools with titles and annotations", async () => {
      const { factory } = testServer();
      const { client, close } = await connect(factory, era, transport);
      try {
        expect(client.getNegotiatedProtocolVersion()).toBe(EXPECTED_PROTOCOL[era]);
        const { tools } = await client.listTools();
        expect(tools.map((tool) => tool.name)).toEqual([
          "vrm_capabilities",
          "vrm_find_site_id",
          "vrm_get_installation_tags",
          "vrm_get_system_overview",
          "vrm_get_user_me",
          "vrm_list_installations",
          "vrm_search_user_installations",
          "vrm_get_energy_summary",
          "vrm_get_live_status",
          "vrm_site_health_check"
        ]);
        const titles = new Map(allDefinitions().map((def) => [def.name, def.title]));
        for (const tool of tools) {
          expect(tool.title).toBe(titles.get(tool.name));
          expect(tool.annotations).toEqual({
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true
          });
          expect(tool.outputSchema?.required).toEqual(["data", "meta"]);
        }
      } finally {
        await close();
      }
    });

    it("calls the new-core exemplar and returns structuredContent that matches the listed schema", async () => {
      const { factory, fake } = testServer();
      fake.on("GET", "/users/me", { json: ME.body });
      const { client, close } = await connect(factory, era, transport);
      try {
        const { tools } = await client.listTools();
        const result = await client.callTool({ name: "vrm_get_user_me", arguments: {} });
        expect(result.isError).toBeUndefined();
        assertMatchesOutputSchema(
          tools.find((tool) => tool.name === "vrm_get_user_me")!,
          structuredOf(result)
        );
        expect(structuredOf(result)).toMatchObject({
          data: { idUser: 22, name: "Demo User", email: "d***@victronenergy.com", country: "The Netherlands" },
          meta: { demo: false, stale: false, cached: false }
        });
        expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(structuredOf(result));
        expect(fake.requests[0]?.headers.get("x-authorization")).toBe(`Token ${TEST_TOKEN}`);
        fake.assertNoTokenLeak(result);
      } finally {
        await close();
      }
    });

    it("serves a migrated domain tool that chains two VRM calls", async () => {
      const { factory, fake } = testServer();
      fake.on("GET", "/users/me", { json: ME.body }).on("GET", "/users/22/installations", { json: INSTALLATIONS });
      const { client, close } = await connect(factory, era, transport);
      try {
        const { tools } = await client.listTools();
        const result = await client.callTool({ name: "vrm_list_installations", arguments: {} });
        expect(result.isError).toBeUndefined();
        assertMatchesOutputSchema(
          tools.find((tool) => tool.name === "vrm_list_installations")!,
          structuredOf(result)
        );
        expect(structuredOf(result)).toMatchObject({
          data: { idUser: 22, count: 1, installations: [{ idSite: 151734, name: "35ft Yacht" }] }
        });
        fake.assertNoTokenLeak(result);
      } finally {
        await close();
      }
    });

    it("returns bad arguments as an isError tool result and an unknown tool as a protocol error", async () => {
      const { factory } = testServer();
      const { client, close } = await connect(factory, era, transport);
      try {
        const bad = await client.callTool({
          name: "vrm_get_system_overview",
          arguments: { idSite: "abc" }
        });
        expect(bad.isError).toBe(true);
        expect((bad.content[0] as { text: string }).text).toMatch(/Input validation error/);
        await expect(client.callTool({ name: "vrm_nope", arguments: {} })).rejects.toThrow(/vrm_nope/);
      } finally {
        await close();
      }
    });
  });
});

/**
 * Every registered tool, not only the exemplars, called once per era and transport with the
 * routes scripted from fixtures (test/support-matrix/happy-paths.ts). The listed outputSchema is
 * checked with an independent validator (Ajv 2020-12) against what each client actually received.
 */
describe("every tool on every era and transport", () => {
  // Write tools need a human approval round trip; test/write-dual-era.test.ts runs them per era.
  const names = readDefinitions()
    .map((def) => def.name)
    .sort();

  it("the matrix lists exactly the registered tools", async () => {
    const { client, close } = await connect(testServer(ALL_TOOLSETS_ENV).factory, "modern", "http");
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual(names);
    } finally {
      await close();
    }
  });

  describe.each(TRANSPORTS)("%s transport", (transport) => {
    describe.each(ERAS)("%s client", (era) => {
      // One connection per era and transport, as a real client would hold; the cache is off so
      // each call's VRM requests are its own.
      const { factory, fake } = testServer({ ...ALL_TOOLSETS_ENV, VRM_CACHE: "0" });
      scriptAllRoutes(fake);
      let connection: Connected;
      let tools: Tool[];
      beforeAll(async () => {
        connection = await connect(factory, era, transport);
        tools = (await connection.client.listTools()).tools;
      });
      afterAll(async () => {
        await connection.close();
      });

      it.each(names)("%s returns structuredContent valid against its listed outputSchema", async (name) => {
        const tool = tools.find((candidate) => candidate.name === name) as Tool;
        const before = fake.requests.length;
        const result = await connection.client.callTool({ name, arguments: happyArgs(tool) });
        expect(result.isError, JSON.stringify(result.content)).toBeUndefined();
        assertMatchesOutputSchema(tool, structuredOf(result));
        expect((structuredOf(result) as { meta: { demo: boolean } }).meta.demo).toBe(false);
        expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(structuredOf(result));
        // Every tool reads VRM (vrm_capabilities checks the token), always with the configured token.
        const sent = fake.requests.slice(before).map((request) => request.headers.get("x-authorization"));
        expect(new Set(sent)).toEqual(new Set([`Token ${ALL_TOOLSETS_ENV.VRM_TOKEN}`]));
        fake.assertNoTokenLeak(result);
        // ADR-006: every timestamp in data is local ISO 8601 with an explicit offset, never "Z"
        // or milliseconds (meta.asOf is the one documented UTC field).
        const isoLike = JSON.stringify((structuredOf(result) as { data: unknown }).data).match(
          /"\d{4}-\d{2}-\d{2}T[^"]*"/g
        );
        for (const value of isoLike ?? [])
          expect(value, name).toMatch(/^"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}"$/);
      });
    });
  });
});
