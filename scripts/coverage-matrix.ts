/**
 * Generates docs/API-COVERAGE.md: every operation of the pinned official VRM specifications
 * (spec/PINNED.json), with the registered tools that call it, or why none does.
 *
 *   npm run docs:generate     rewrite the generated docs
 *   npm test                  test/docs-generated.test.ts fails while the committed file is stale
 *
 * Inputs: the pinned specs (never the network), the tool registry (which tools exist), a static
 * analysis of the tool handlers (which operations each tool reaches), src/vrm/routes.ts (which
 * POSTs are read-safe, which routes are writes) and scripts/coverage-policy.ts (deliberate exclusions).
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as z from "zod";
import { registerAllDomains } from "../src/tools/index.js";
import { ROUTES } from "../src/vrm/routes.js";
import { registrationHost } from "../test/support/host.js";
import { COVERAGE_POLICY } from "./coverage-policy.js";
import { formatMarkdown } from "./lib/markdown.js";
import { buildMatrix } from "./lib/matrix.js";
import { loadOperations } from "./lib/openapi.js";
import { renderCoverage } from "./lib/render-coverage.js";
import { analyzeToolRoutes, createProjectProgram } from "./lib/tool-routes.js";
import type { ApiName } from "./lib/openapi.js";
import type { SpecSource } from "./lib/render-coverage.js";
import type { Endpoint, RouteTable } from "./lib/tool-routes.js";

export const ROOT = join(import.meta.dirname, "..");
export const OUTPUT = "docs/API-COVERAGE.md";
export const PINS_FILE = "spec/PINNED.json";

export const Pins = z.object({
  fetchedAt: z.iso.date(),
  files: z.array(
    z.object({ path: z.string(), source: z.string(), url: z.url(), sha256: z.string().regex(/^[0-9a-f]{64}$/) })
  )
});
export type Pins = z.infer<typeof Pins>;

/** The two API specifications and the root file of each, in report order. */
export const SPECS: readonly { api: ApiName; title: string; root: string }[] = [
  { api: "vrm", title: "VRM API v2", root: "spec/vrm-api/docs/openapi.yaml" },
  { api: "reports", title: "VRM Reports API", root: "spec/reports-api/openapi.yaml" }
];

export function readPins(rootDir: string): Pins {
  return Pins.parse(JSON.parse(String(readFileSync(join(rootDir, PINS_FILE)))));
}

/** Names of every tool the server can register (all toolsets, before selection). */
export function registeredToolNames(): string[] {
  const host = registrationHost();
  registerAllDomains(host);
  return host.queued.map((def) => def.name).sort();
}

/** Restricts the analysis to registered tools; every registered tool must have been found. */
export function registeredUsage(
  analysed: ReadonlyMap<string, readonly Endpoint[]>,
  registered: readonly string[]
): Map<string, readonly Endpoint[]> {
  const missing = registered.filter((name) => !analysed.has(name));
  if (missing.length > 0) throw new Error(`No handler found by the static analysis for: ${missing.join(", ")}`);
  return new Map(registered.map((name) => [name, analysed.get(name) as readonly Endpoint[]]));
}

/** The non-internal routes of the request core, read routes or (with `write`) write routes. */
export function routeEndpoints(routes: RouteTable, write = false): Endpoint[] {
  return Object.values(routes)
    .filter((route) => route.internal !== true && (route.write === true) === write)
    .map((route) => ({ host: route.host, method: route.method, path: route.path }));
}

/** Spec sources for the report header; every specification root must be pinned. */
export function specSources(pins: Pins): SpecSource[] {
  return SPECS.map((spec) => {
    const pin = pins.files.find((file) => file.path === spec.root);
    if (pin === undefined) throw new Error(`${spec.root} is not listed in spec/PINNED.json`);
    return { api: spec.api, title: spec.title, url: pin.url, sha256: pin.sha256 };
  });
}

export async function generateCoverageMatrix(rootDir: string = ROOT): Promise<string> {
  const pins = readPins(rootDir);
  const sources = specSources(pins);
  const operations = SPECS.flatMap((spec) => loadOperations(join(rootDir, spec.root), spec.api));
  const analysed = analyzeToolRoutes({ program: createProjectProgram(rootDir), routes: ROUTES, rootDir });
  const matrix = buildMatrix({
    operations,
    usage: registeredUsage(analysed, registeredToolNames()),
    routes: routeEndpoints(ROUTES),
    writes: routeEndpoints(ROUTES, true),
    policy: COVERAGE_POLICY
  });
  return formatMarkdown(renderCoverage({ matrix, sources, fetchedAt: pins.fetchedAt }), join(rootDir, OUTPUT));
}
