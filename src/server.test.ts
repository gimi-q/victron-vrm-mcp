import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { connectHttp } from "../test/support/clients.js";
import { FAKE_BASE_URLS, FakeVrm } from "../test/support/fake-vrm.js";
import { ManualClock } from "../test/support/clock.js";
import { TEST_TOKEN, testServer } from "../test/support/server.js";
import * as library from "./index.js";
import { parseConfig } from "./config.js";
import { createLogger } from "./log.js";
import {
  INSTRUCTIONS,
  SERVER_TITLE,
  WRITE_INSTRUCTIONS,
  WRITE_SERVER_TITLE,
  authFromConfig,
  createServerFactory,
  createWriteDeps,
  instructionsFor
} from "./server.js";
import { createVrmRuntime } from "./vrm/http.js";
import { MCP_NAME, PACKAGE_NAME, VERSION } from "./version.js";

describe("authFromConfig", () => {
  it("prefers demo, then a token, else none", () => {
    expect(authFromConfig({ demo: true, token: "x", tokenKind: "Token" })).toEqual({ kind: "demo" });
    expect(authFromConfig({ demo: false, token: "x", tokenKind: "Bearer" })).toEqual({
      kind: "token",
      token: "x",
      tokenKind: "Bearer"
    });
    expect(authFromConfig({ demo: false, token: undefined, tokenKind: "Token" })).toEqual({ kind: "none" });
  });
});

describe("write tier wiring (ADR-012)", () => {
  const logger = createLogger({ level: "silent" });
  const writer = { executeWrite: () => Promise.reject(new Error("unused")) };

  it("builds no write deps while VRM_WRITE is off", () => {
    expect(createWriteDeps({ config: parseConfig({}).config, logger }, writer)).toBeUndefined();
  });

  it("builds the write deps from the config, with the wall clock and no file by default", () => {
    const { config } = parseConfig({ VRM_WRITE: "1", VRM_WRITE_SITES: "3" });
    const write = createWriteDeps({ config, logger }, writer);
    expect(write).toMatchObject({ config: config.write, writer, runtime: { sent: [] } });
    expect(write).not.toHaveProperty("approvalTimeoutMs");
    expect(() => {
      write?.audit.record({ tool: "t", idSite: 3, outcome: "applied", approval: "host", changes: [], verified: true });
    }).not.toThrow();
    expect(createWriteDeps({ config, logger, approvalTimeoutMs: 5 }, writer)?.approvalTimeoutMs).toBe(5);
  });

  it("says in the title and instructions that writes need approval", async () => {
    expect(instructionsFor(false)).toBe(INSTRUCTIONS);
    expect(instructionsFor(true).startsWith(WRITE_INSTRUCTIONS)).toBe(true);
    expect(instructionsFor(true)).toContain("Start with vrm_get_user_me");
    const { client, close } = await connectHttp(
      testServer({ VRM_TOKEN: TEST_TOKEN, VRM_WRITE: "1", VRM_WRITE_SITES: "3" }).factory,
      "legacy"
    );
    expect(client.getServerVersion()).toMatchObject({ title: WRITE_SERVER_TITLE });
    expect(client.getInstructions()).toBe(instructionsFor(true));
    await close();
  });
});

describe("createServerFactory", () => {
  it("advertises identity, title and instructions", async () => {
    const { client, close } = await connectHttp(testServer().factory, "legacy");
    expect(client.getServerVersion()).toMatchObject({ name: MCP_NAME, version: VERSION, title: SERVER_TITLE });
    expect(client.getInstructions()).toBe(INSTRUCTIONS);
    await close();
  });

  // Regression (conformance server-stateless sep-2575-server-sends-tools-list-changed-on-subscription):
  // the SDK default advertised tools.listChanged: true, but the tool list is fixed before connect
  // and no notification is ever sent.
  it.each(["modern", "legacy"] as const)(
    "declares every list as fixed (listChanged: false), %s client",
    async (era) => {
      const { client, close } = await connectHttp(testServer().factory, era);
      const capabilities = client.getServerCapabilities();
      expect(capabilities?.tools).toEqual({ listChanged: false });
      expect(capabilities?.resources).toEqual({ listChanged: false });
      expect(capabilities?.prompts).toEqual({ listChanged: false });
      await close();
    }
  );

  it("shares one cache across servers built by the same factory (stateless HTTP builds one per request)", async () => {
    const server = testServer();
    server.fake.on("GET", "/users/me", { json: { success: true, user: { id: 1, name: "n" } } });
    for (let i = 0; i < 2; i++) {
      const { client, close } = await connectHttp(server.factory, "modern");
      await client.callTool({ name: "vrm_get_user_me", arguments: {} });
      await close();
    }
    expect(server.fake.requests).toHaveLength(1);
  });

  it("uses the runtime it is given, so limiter and cache state is shared with the caller", async () => {
    const fake = new FakeVrm().on("GET", "/users/me", { json: { success: true, user: { id: 1, name: "n" } } });
    const runtime = createVrmRuntime();
    const factory = createServerFactory({
      config: parseConfig({ VRM_TOKEN: TEST_TOKEN }).config,
      logger: createLogger({ level: "silent" }),
      runtime,
      testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS, clock: new ManualClock() }
    });
    const { client, close } = await connectHttp(factory, "modern");
    await client.callTool({ name: "vrm_get_user_me", arguments: {} });
    await close();
    expect(runtime.limiters.size).toBe(1);
    expect(runtime.cache.size).toBeGreaterThan(0);
  });

  it("creates its own runtime when none is given", async () => {
    const factory = createServerFactory({ config: parseConfig({}).config, logger: createLogger({ level: "silent" }) });
    const { client, close } = await connectHttp(factory, "modern");
    expect((await client.listTools()).tools.length).toBe(10);
    await close();
  });

  it("honours VRM_TOOLSETS and VRM_TOOLS", async () => {
    const pick = async (env: Record<string, string>) => {
      const { client, close } = await connectHttp(testServer(env).factory, "modern");
      const { tools } = await client.listTools();
      await close();
      return tools.map((tool) => tool.name);
    };
    expect(await pick({ VRM_TOOLS: "vrm_get_stats,vrm_get_user_me" })).toEqual(["vrm_get_user_me", "vrm_get_stats"]);
    expect(await pick({ VRM_TOOLSETS: "location" })).toEqual(["vrm_get_gps_track", "vrm_get_site_location"]);
    expect((await pick({ VRM_TOOLSETS: "all,widgets,location,admin-readonly" })).length).toBe(34);
  });
});

describe("package identity", () => {
  it("matches package.json", () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect([pkg.name, pkg.version, pkg.mcpName]).toEqual([PACKAGE_NAME, VERSION, MCP_NAME]);
    expect(pkg.bin).toEqual({ "vrm-mcp": "dist/bin.js" });
  });

  it("exports the public library API", () => {
    expect(Object.keys(library).sort()).toEqual(
      [
        "ConfigError",
        "DEFAULT_TOOLSETS",
        "INSTRUCTIONS",
        "MCP_NAME",
        "PACKAGE_NAME",
        "PINNED_BASE_URLS",
        "READ_ONLY_ANNOTATIONS",
        "TOOLSETS",
        "TOOLSET_NAMES",
        "VERSION",
        "VrmError",
        "VrmHttp",
        "createLogger",
        "createServerFactory",
        "createVrmRuntime",
        "defineTool",
        "parseConfig",
        "redactConfig",
        "registerVrmTool",
        "startHttp",
        "startStdio"
      ].sort()
    );
  });
});
