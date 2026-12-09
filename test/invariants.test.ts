/**
 * Invariants over every tool the server can expose. These are the same checks registerVrmTool
 * runs at startup, plus properties only visible in tools/list.
 */
import { describe, expect, it } from "vitest";
import { hasTypeArrays } from "../src/json-schema.js";
import { READ_ONLY_ANNOTATIONS, SEP_986_NAME, validateToolDefinition } from "../src/registry.js";
import { TOOLSET_NAMES } from "../src/toolsets.js";
import { allDefinitions, listTools } from "./support/catalog.js";

/**
 * Read-only tools whose repeated calls still have an effect outside VRM's data, with the reason.
 * Each must say so in its description.
 */
const NOT_IDEMPOTENT: Readonly<Record<string, string>> = {
  vrm_download_report: "when VRM answers 202 it emails the report; every such call sends another email"
};

describe("tool invariants", () => {
  const definitions = allDefinitions();

  it("registers the expected number of tools (34, all on the new core)", () => {
    expect(definitions).toHaveLength(34);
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

  it("every v1 tool is read-only and says so truthfully", () => {
    for (const def of definitions) {
      const expected = { ...READ_ONLY_ANNOTATIONS, idempotentHint: !Object.hasOwn(NOT_IDEMPOTENT, def.name) };
      expect({ ...READ_ONLY_ANNOTATIONS, ...def.annotations }, def.name).toEqual(expected);
    }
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
    for (const tool of await listTools()) {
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
    const first = await listTools();
    const second = await listTools();
    expect(first.map((tool) => tool.name)).toEqual(second.map((tool) => tool.name));
    const rank = (toolset: string) => TOOLSET_NAMES.indexOf(toolset as (typeof TOOLSET_NAMES)[number]);
    const byName = new Map(definitions.map((def) => [def.name, def.toolset]));
    const keys = first.map((tool) => [rank(byName.get(tool.name) as string), tool.name] as const);
    expect(keys).toEqual([...keys].sort((a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : 1)));
    expect(first).toHaveLength(definitions.length);
  });

  it("listed schemas are portable: no type arrays, no $schema, strict inputs, output envelope", async () => {
    for (const tool of await listTools()) {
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
