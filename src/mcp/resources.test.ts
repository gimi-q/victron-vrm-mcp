import { McpServer, ResourceNotFoundError } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { registrationHost } from "../../test/support/host.js";
import { createLogger } from "../log.js";
import { registerAllDomains } from "../tools/index.js";
import { VrmError } from "../vrm/errors.js";
import { createExtrasContext } from "./context.js";
import { LIST_CACHE_HINTS, registerMcpExtras } from "./index.js";
import { JSON_MIME_TYPE, RESOURCES, SITE_CARD_TEMPLATE, guarded, registerResources, withMeta } from "./resources.js";

function context(level: "debug" | "silent" = "debug") {
  const logs: string[] = [];
  const host = registrationHost();
  registerAllDomains(host);
  host.enabled = new Set(host.queued.map((def) => def.name));
  const logger = createLogger({ level, sink: (line) => logs.push(line) });
  return { context: createExtrasContext({ ...host, deps: { ...host.deps, logger } }, undefined), logs };
}

describe("resource definitions", () => {
  it("are four JSON references for the assistant, with cache hints the SDK accepts", () => {
    expect(RESOURCES.map((resource) => [resource.name, resource.uri, resource.fromVrm])).toEqual([
      ["attribute-codes", "vrm://reference/attribute-codes", true],
      ["stats-reference", "vrm://reference/stats", false],
      ["error-codes", "vrm://reference/errors", false],
      ["toolsets", "vrm://reference/toolsets", false]
    ]);
    for (const resource of RESOURCES) {
      expect(resource.annotations.audience).toEqual(["assistant"]);
      expect(resource.description).toMatch(/^[\x20-\x7e]{60,400}$/);
      expect(resource.title).toMatch(/^[\x20-\x7e]{5,60}$/);
    }
    expect(RESOURCES.map((resource) => resource.cacheHint)).toEqual([
      { ttlMs: 1_800_000, cacheScope: "private" },
      { ttlMs: 3_600_000, cacheScope: "public" },
      { ttlMs: 3_600_000, cacheScope: "public" },
      { ttlMs: 3_600_000, cacheScope: "public" }
    ]);
    expect(RESOURCES.map((resource) => resource.annotations.priority)).toEqual([0.6, 0.5, 0.4, 0.3]);
    expect([JSON_MIME_TYPE, SITE_CARD_TEMPLATE]).toEqual(["application/json", "vrm://installations/{idSite}"]);
    expect(LIST_CACHE_HINTS).toEqual({
      "prompts/list": { ttlMs: 3_600_000, cacheScope: "public" },
      "resources/list": { ttlMs: 3_600_000, cacheScope: "public" },
      "resources/templates/list": { ttlMs: 3_600_000, cacheScope: "public" }
    });
  });

  it("pins the listed metadata", () => {
    expect(RESOURCES.map(({ read: _read, schema: _schema, ...rest }) => rest)).toMatchSnapshot();
  });
});

describe("registration", () => {
  it("declares resources without listChanged and adds completions for the template", () => {
    const server = new McpServer({ name: "t", version: "0" });
    registerResources(server, context().context);
    expect(server.server.getCapabilities()).toEqual({ resources: { listChanged: false }, completions: {} });
  });

  it("registerMcpExtras registers resources and the prompts it can serve", () => {
    const server = new McpServer({ name: "t", version: "0" });
    const host = registrationHost();
    registerAllDomains(host);
    host.enabled = new Set(["vrm_get_system_overview"]);
    expect(registerMcpExtras(server, host, [1])).toEqual({ prompts: ["vrm_daily_health_check"] });
    expect(server.server.getCapabilities()).toMatchObject({ resources: {}, prompts: {}, completions: {} });
  });
});

describe("guarded", () => {
  const ok = { contents: [] };

  it("passes results and SDK protocol errors through", async () => {
    const { context: ctx, logs } = context();
    expect(await guarded(ctx, "vrm://x", () => Promise.resolve(ok))).toBe(ok);
    const notFound = new ResourceNotFoundError("vrm://x");
    await expect(guarded(ctx, "vrm://x", () => Promise.reject(notFound))).rejects.toBe(notFound);
    expect(logs).toEqual([]);
  });

  it("logs VRM failures as warnings with their code", async () => {
    const { context: ctx, logs } = context();
    await expect(guarded(ctx, "vrm://x", () => Promise.reject(new VrmError("timeout")))).rejects.toMatchObject({
      code: -32603,
      data: { code: "timeout", retryable: true }
    });
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0]!)).toMatchObject({
      level: "warn",
      msg: "resource read failed",
      uri: "vrm://x",
      code: "timeout"
    });
  });

  it("logs other failures as errors with the cause, and hides the cause from the client", async () => {
    const { context: ctx, logs } = context();
    const error: unknown = await guarded(ctx, "vrm://x", () => Promise.reject(new TypeError("schema broke"))).catch(
      (caught: unknown) => caught
    );
    expect(error).toMatchObject({ code: -32603, message: "Internal error in this MCP server" });
    expect(JSON.stringify(error)).not.toContain("schema broke");
    expect(JSON.parse(logs[0]!)).toMatchObject({ level: "error", uri: "vrm://x", why: "TypeError: schema broke" });
  });
});

describe("withMeta", () => {
  it("stamps asOf with the server clock when no VRM response was recorded", async () => {
    const host = registrationHost();
    const ctx = createExtrasContext({ ...host, deps: { ...host.deps, now: () => Date.UTC(2026, 0, 2) } }, undefined);
    expect(await withMeta(ctx, () => Promise.resolve({ a: 1 }))).toEqual({
      data: { a: 1 },
      meta: { demo: false, asOf: "2026-01-02T00:00:00.000Z", stale: false, cached: false }
    });
  });

  it("uses the wall clock when the host has none", () => {
    const ctx = createExtrasContext(registrationHost(), undefined);
    const before = Date.now();
    const now = ctx.now();
    expect(now).toBeGreaterThanOrEqual(before);
    expect(now).toBeLessThanOrEqual(Date.now());
  });
});
