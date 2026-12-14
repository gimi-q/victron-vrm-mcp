/**
 * Offline tool-selection evals (test/evals/scenarios.json). No model is called. For each realistic
 * user question this checks that a model could pick the expected tool from what the server
 * actually lists under the scenario's toolsets:
 * - every expected tool exists and is listed (enabled) with those toolsets;
 * - the listed title or description of an expected tool names each key concept of the question,
 *   because a description is all a model sees when it chooses;
 * - for allOf chains, each later tool's description names where its input comes from or the
 *   earlier tool names it (checked through the concepts).
 * Across the set: at least 40 scenarios, unique ids and questions, and every tool the server can
 * expose is expected by at least one scenario, so a new tool without an eval fails here.
 * The optional live run against a model is described in docs/TESTING.md.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { allDefinitions, listTools } from "../support/catalog.js";
import { TEST_TOKEN } from "../support/server.js";
import type { Tool } from "@modelcontextprotocol/client";

const Scenario = z
  .object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    question: z.string().min(10),
    toolsets: z.string().min(1),
    oneOf: z.array(z.string()).min(1).optional(),
    allOf: z.array(z.string()).min(2).optional(),
    concepts: z.array(z.string().min(2)).min(1)
  })
  .strict()
  .refine((scenario) => (scenario.oneOf === undefined) !== (scenario.allOf === undefined), {
    error: "exactly one of oneOf or allOf"
  });
type Scenario = z.infer<typeof Scenario>;

const FILE = join(import.meta.dirname, "scenarios.json");
const { scenarios } = z
  .object({ $comment: z.string(), scenarios: z.array(Scenario) })
  .parse(JSON.parse(readFileSync(FILE, "utf8")));

const expected = (scenario: Scenario): string[] => scenario.oneOf ?? scenario.allOf ?? [];
/** Scenarios for the write toolset run with the write tier on for one site (ADR-012). */
const envFor = (scenario: Scenario): Record<string, string> =>
  scenario.toolsets === "default"
    ? { VRM_TOKEN: TEST_TOKEN }
    : scenario.toolsets.split(",").includes("write")
      ? { VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: scenario.toolsets, VRM_WRITE: "1", VRM_WRITE_SITES: "151734" }
      : { VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: scenario.toolsets };

/** tools/list per distinct toolsets value, fetched once. */
const listings = new Map<string, Tool[]>();
for (const scenario of scenarios) {
  if (!listings.has(scenario.toolsets)) listings.set(scenario.toolsets, await listTools(envFor(scenario)));
}
const listed = (scenario: Scenario): Tool[] => listings.get(scenario.toolsets) ?? [];
const searchable = (tool: Tool) => `${tool.title ?? ""}\n${tool.description ?? ""}`.toLowerCase();

describe("eval scenario set", () => {
  it("has at least 40 scenarios with unique ids and questions", () => {
    expect(scenarios.length).toBeGreaterThanOrEqual(40);
    expect(new Set(scenarios.map((scenario) => scenario.id)).size).toBe(scenarios.length);
    expect(new Set(scenarios.map((scenario) => scenario.question)).size).toBe(scenarios.length);
  });

  it("expects every tool the server can expose at least once", () => {
    const covered = new Set(scenarios.flatMap(expected));
    const missing = allDefinitions()
      .map((definition) => definition.name)
      .filter((name) => !covered.has(name));
    expect(missing, "add a scenario for each of these tools").toEqual([]);
  });
});

describe.each(scenarios.map((scenario) => [scenario.id, scenario] as const))("scenario %s", (_id, scenario) => {
  it("expects tools that exist and are listed with the scenario's toolsets", () => {
    const known = new Set(allDefinitions().map((definition) => definition.name));
    const names = new Set(listed(scenario).map((tool) => tool.name));
    for (const name of expected(scenario)) {
      expect(known.has(name), `${name} is a registered tool`).toBe(true);
      expect(names.has(name), `${name} is listed with VRM_TOOLSETS=${scenario.toolsets}`).toBe(true);
    }
  });

  it("names every key concept in an expected tool's title or description", () => {
    const texts = listed(scenario)
      .filter((tool) => expected(scenario).includes(tool.name))
      .map(searchable);
    for (const concept of scenario.concepts) {
      expect(
        texts.some((text) => text.includes(concept.toLowerCase())),
        `"${concept}" in the description of ${expected(scenario).join(" or ")}`
      ).toBe(true);
    }
  });
});
