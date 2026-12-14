/**
 * Invariants over every tool the server can expose. These are the same checks registerVrmTool
 * runs at startup, plus properties only visible in tools/list.
 */
import { describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { parseConfig } from "../src/config.js";
import { createLogger } from "../src/log.js";
import { createToolHost, defineTool, finalizeTools, registerVrmTool } from "../src/registry.js";
import { VrmHttp } from "../src/vrm/http.js";
import { createWriteRuntime } from "../src/write/state.js";
import type { ToolContext } from "../src/registry.js";
import type { McpServer } from "@modelcontextprotocol/server";
import { hasTypeArrays } from "../src/json-schema.js";
import { READ_ONLY_ANNOTATIONS, SEP_986_NAME, validateToolDefinition } from "../src/registry.js";
import { TOOLSET_NAMES } from "../src/toolsets.js";
import {
  ALL_TOOLSETS_ENV,
  ALL_WITH_WRITES_ENV,
  allDefinitions,
  listTools,
  readDefinitions
} from "./support/catalog.js";

/**
 * Read-only tools whose repeated calls still have an effect outside VRM's data, with the reason.
 * Each must say so in its description.
 */
const NOT_IDEMPOTENT: Readonly<Record<string, string>> = {
  vrm_download_report: "when VRM answers 202 it emails the report; every such call sends another email"
};

/** The write tools (ADR-012) and their annotations: destructive when state is replaced or removed. */
const WRITE_TOOLS: Readonly<Record<string, { destructiveHint: boolean; idempotentHint: boolean }>> = {
  vrm_clear_alarm: { destructiveHint: true, idempotentHint: true },
  vrm_create_alarm_rule: { destructiveHint: false, idempotentHint: false },
  vrm_update_alarm_rule: { destructiveHint: true, idempotentHint: true },
  vrm_delete_alarm_rule: { destructiveHint: true, idempotentHint: true },
  vrm_add_installation_tag: { destructiveHint: false, idempotentHint: true },
  vrm_remove_installation_tag: { destructiveHint: true, idempotentHint: true },
  vrm_set_favorite: { destructiveHint: false, idempotentHint: true },
  vrm_reset_forecasts: { destructiveHint: true, idempotentHint: false },
  vrm_update_site_settings: { destructiveHint: true, idempotentHint: true },
  vrm_update_dynamic_ess_settings: { destructiveHint: true, idempotentHint: true }
};

describe("tool invariants", () => {
  const definitions = allDefinitions();
  const reads = readDefinitions();

  it("registers the expected number of tools (34 read-only, 10 write)", () => {
    expect(reads).toHaveLength(34);
    expect(definitions).toHaveLength(44);
    expect(
      definitions
        .filter((def) => def.toolset === "write")
        .map((def) => def.name)
        .sort()
    ).toEqual(Object.keys(WRITE_TOOLS).sort());
  });

  it("every definition passes the registration rules", () => {
    expect(definitions.flatMap((def) => validateToolDefinition(def))).toEqual([]);
  });

  it("names are unique and SEP-986 compliant; the removed auth tools are gone", () => {
    const names = definitions.map((def) => def.name);
    expect(new Set(names).size).toBe(names.length);
    for (const name of names) expect(name).toMatch(SEP_986_NAME);
    expect(names.filter((name) => name.startsWith("vrm_auth_"))).toEqual([]);
  });

  it("every read tool is read-only and says so truthfully", () => {
    for (const def of reads) {
      const expected = { ...READ_ONLY_ANNOTATIONS, idempotentHint: !Object.hasOwn(NOT_IDEMPOTENT, def.name) };
      expect({ ...READ_ONLY_ANNOTATIONS, ...def.annotations }, def.name).toEqual(expected);
    }
  });

  it("every write tool says it is not read-only, and whether it is destructive and idempotent", () => {
    for (const def of definitions.filter((item) => item.toolset === "write")) {
      expect({ ...READ_ONLY_ANNOTATIONS, ...def.annotations }, def.name).toEqual({
        readOnlyHint: false,
        openWorldHint: true,
        ...WRITE_TOOLS[def.name]
      });
    }
  });

  it.each([
    ["no settings", {}],
    ["every read toolset", ALL_TOOLSETS_ENV],
    ["VRM_TOOLSETS=write", { VRM_TOKEN: "x-token-0123456789", VRM_TOOLSETS: "write,core" }],
    [
      "VRM_TOOLS naming write tools",
      { VRM_TOKEN: "x-token-0123456789", VRM_TOOLS: "vrm_set_favorite,vrm_get_user_me" }
    ],
    ["VRM_WRITE_SITES without VRM_WRITE", { ...ALL_TOOLSETS_ENV, VRM_WRITE_SITES: "151734" }],
    ["VRM_WRITE=0", { ...ALL_TOOLSETS_ENV, VRM_WRITE: "0", VRM_WRITE_SITES: "151734" }]
  ])("lists no write tool while VRM_WRITE is off (%s)", async (_label, env) => {
    const tools = await listTools(env);
    expect(tools.length).toBeGreaterThan(0);
    expect(tools.filter((tool) => tool.annotations?.readOnlyHint !== true).map((tool) => tool.name)).toEqual([]);
    expect(tools.filter((tool) => Object.hasOwn(WRITE_TOOLS, tool.name))).toEqual([]);
  });

  it("lists every write tool, and only those as not read-only, once VRM_WRITE and VRM_WRITE_SITES are set", async () => {
    const tools = await listTools(ALL_WITH_WRITES_ENV);
    expect(
      tools
        .filter((tool) => tool.annotations?.readOnlyHint === false)
        .map((tool) => tool.name)
        .sort()
    ).toEqual(Object.keys(WRITE_TOOLS).sort());
    expect(tools).toHaveLength(definitions.length);
  });

  it("every site-scoped tool takes the site as idSite, never siteId", async () => {
    const tools = await listTools();
    expect(
      tools.filter((tool) => Object.hasOwn(tool.inputSchema.properties ?? {}, "siteId")).map((t) => t.name)
    ).toEqual([]);
    // The rename is real: the alarms, diagnostics and DESS tools take idSite.
    const withIdSite = tools.filter((tool) => Object.hasOwn(tool.inputSchema.properties ?? {}, "idSite"));
    expect(withIdSite.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["vrm_get_alarm_log", "vrm_get_diagnostics", "vrm_get_dynamic_ess"])
    );
  });

  it("output schemas follow the one time convention (ADR-006): no { ts, tsLocal, tz } objects, a named zone", async () => {
    interface Node {
      properties?: Record<string, Node>;
      items?: Node;
      anyOf?: Node[];
    }
    const keys = (node: Node | undefined): string[] =>
      node === undefined
        ? []
        : [
            ...Object.entries(node.properties ?? {}).flatMap(([key, child]) => [key, ...keys(child)]),
            ...keys(node.items),
            ...(node.anyOf ?? []).flatMap(keys)
          ];
    const TIME = /^(at|ts|endTs|start|end|firstTs|lastTs|lastSeen|lastSeenAt|lastConnection|loggedAt|lastReset)$|At$/;
    const offenders: string[] = [];
    for (const tool of await listTools(ALL_WITH_WRITES_ENV)) {
      const data = (tool.outputSchema as { properties: { data: Node } }).properties.data;
      const all = keys(data);
      if (all.includes("tsLocal") || all.includes("tz")) offenders.push(`${tool.name}: tsLocal/tz`);
      if (all.some((key) => TIME.test(key)) && !all.includes("timeZone") && !all.includes("timezone"))
        offenders.push(`${tool.name}: times without a timeZone`);
    }
    expect(offenders).toEqual([]);
  });

  it("every tool belongs to a known toolset", () => {
    for (const def of definitions) expect(TOOLSET_NAMES).toContain(def.toolset);
  });

  it("tools/list is deterministic, sorted by toolset then name, and complete", async () => {
    const first = await listTools(ALL_WITH_WRITES_ENV);
    const second = await listTools(ALL_WITH_WRITES_ENV);
    expect(first.map((tool) => tool.name)).toEqual(second.map((tool) => tool.name));
    const rank = (toolset: string) => TOOLSET_NAMES.indexOf(toolset as (typeof TOOLSET_NAMES)[number]);
    const byName = new Map(definitions.map((def) => [def.name, def.toolset]));
    const keys = first.map((tool) => [rank(byName.get(tool.name) as string), tool.name] as const);
    expect(keys).toEqual([...keys].sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1)));
    expect(first).toHaveLength(definitions.length);
  });

  it("listed schemas are portable: no type arrays, no $schema, strict inputs, output envelope", async () => {
    for (const tool of await listTools(ALL_WITH_WRITES_ENV)) {
      expect(hasTypeArrays(tool.inputSchema), tool.name).toBe(false);
      expect(hasTypeArrays(tool.outputSchema), tool.name).toBe(false);
      expect(tool.inputSchema).not.toHaveProperty("$schema");
      expect(tool.outputSchema).not.toHaveProperty("$schema");
      expect(tool.inputSchema.additionalProperties, tool.name).toBe(false);
      // Outputs are open (src/json-schema.ts openObjects): no closed-object keyword anywhere.
      expect(JSON.stringify(tool.outputSchema), tool.name).not.toContain('"additionalProperties":false');
      expect(tool.outputSchema?.required).toEqual(["data", "meta"]);
      expect(tool.title, tool.name).toBe(definitions.find((def) => def.name === tool.name)?.title);
    }
  });
});

/** ADR-012: what a read tool's handler receives can never send a write (source scan: write-gate-source.test.ts). */
describe("write routes are reachable only through the gate (ADR-012)", () => {
  it("a handler's context has no writer, and its client refuses a write route", async () => {
    const writer = { executeWrite: vi.fn() };
    let seen: ToolContext | undefined;
    let handler: ((args: unknown, ctx: unknown) => Promise<unknown>) | undefined;
    const server = { registerTool: (_n: string, _c: unknown, cb: typeof handler) => (handler = cb) };
    const config = parseConfig({ VRM_TOKEN: "x-token-0123456789", VRM_WRITE: "1", VRM_WRITE_SITES: "1" }).config;
    const vrm = new VrmHttp({
      auth: { kind: "token", token: "x-token-0123456789", tokenKind: "Token" },
      timeoutMs: 1000,
      cache: true,
      writeSites: [1]
    });
    const host = createToolHost(server as unknown as McpServer, {
      config: { maxOutputBytes: 100_000, exposePii: false, locationPrecision: "none" },
      vrm,
      logger: createLogger({ level: "silent" }),
      write: { config: config.write, writer, runtime: createWriteRuntime(), audit: { record: vi.fn() } }
    });
    registerVrmTool(
      host,
      defineTool({
        name: "vrm_get_probe",
        title: "Probe",
        toolset: "core",
        description: "Get nothing; captures the tool context for the write-gate invariant (count 0, max 0).",
        input: z.strictObject({}),
        output: z.object({ n: z.int() }),
        handler: async (_args, ctx) => {
          seen = ctx;
          await ctx.vrm.request({ route: "write.favorite", params: { idSite: 1 }, body: { favorite: 1 } });
          return { n: 0 };
        }
      })
    );
    finalizeTools(host, { toolsets: ["core"], tools: undefined, readOnly: true });
    const result = (await handler?.({}, { mcpReq: { signal: undefined, notify: () => Promise.resolve() } })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    expect(result.isError).toBe(true);
    expect(result.content[0]?.text).toContain("Route write.favorite changes state");
    expect(Object.keys(seen ?? {}).sort()).toEqual(["config", "interaction", "logger", "now", "signal", "vrm"]);
    expect(JSON.stringify(Object.keys(seen?.config ?? {}))).not.toContain("write");
    expect(writer.executeWrite).not.toHaveBeenCalled();
  });
});
