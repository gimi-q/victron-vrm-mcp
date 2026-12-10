import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { COVERAGE_POLICY } from "../../scripts/coverage-policy.js";
import {
  ROOT,
  SPECS,
  generateCoverageMatrix,
  readPins,
  registeredToolNames,
  registeredUsage,
  routeEndpoints,
  specSources
} from "../../scripts/coverage-matrix.js";
import { operationKey } from "../../scripts/lib/matrix.js";
import { loadOperations } from "../../scripts/lib/openapi.js";
import { ROUTES } from "../../src/vrm/routes.js";
import type { Pins } from "../../scripts/coverage-matrix.js";

const pin = (path: string, sha = "c".repeat(64)) => ({
  path,
  source: "x",
  url: `https://example.test/${path}`,
  sha256: sha
});

describe("registeredUsage", () => {
  it("keeps registered tools only, in registry order", () => {
    const analysed = new Map([
      ["vrm_b", [{ host: "api" as const, method: "GET", path: "/b" }]],
      ["vrm_a", []],
      ["vrm_unregistered", []]
    ]);
    expect([...registeredUsage(analysed, ["vrm_a", "vrm_b"])]).toEqual([
      ["vrm_a", []],
      ["vrm_b", [{ host: "api", method: "GET", path: "/b" }]]
    ]);
  });

  it("fails when the analysis missed a registered tool", () => {
    expect(() => registeredUsage(new Map(), ["vrm_x", "vrm_y"])).toThrow(
      "No handler found by the static analysis for: vrm_x, vrm_y"
    );
  });
});

describe("routeEndpoints", () => {
  it("lists every read route except internal ones, and the write routes on request", () => {
    const endpoints = routeEndpoints(ROUTES);
    expect(endpoints).toContainEqual({ host: "api", method: "POST", path: "/users/{idUser}/get-site-id" });
    expect(endpoints).toContainEqual({ host: "reports", method: "GET", path: "/download" });
    expect(endpoints.some((endpoint) => endpoint.path === "/auth/loginAsDemo")).toBe(false);
    const writes = routeEndpoints(ROUTES, true);
    expect(writes).toContainEqual({ host: "api", method: "PUT", path: "/installations/{idSite}/tags" });
    expect(writes).toHaveLength(10);
    expect(endpoints.length + writes.length).toBe(Object.keys(ROUTES).length - 1);
    expect(endpoints.some((endpoint) => endpoint.method === "PUT" || endpoint.method === "DELETE")).toBe(false);
  });
});

describe("registeredToolNames", () => {
  it("returns every tool of every toolset, sorted", () => {
    const names = registeredToolNames();
    expect(names).toContain("vrm_get_user_me");
    expect(names).toEqual([...names].sort());
    expect(new Set(names).size).toBe(names.length);
  });
});

describe("pins and sources", () => {
  it("reads and validates spec/PINNED.json", () => {
    const pins = readPins(ROOT);
    expect(pins.fetchedAt).toBe("2026-12-07");
    expect(pins.files.length).toBeGreaterThan(40);
  });

  it("gives one source per specification, from its pinned root file", () => {
    const pins: Pins = { fetchedAt: "2026-12-07", files: SPECS.map((spec, i) => pin(spec.root, String(i).repeat(64))) };
    expect(specSources(pins)).toEqual([
      { api: "vrm", title: "VRM API v2", url: `https://example.test/${SPECS[0]?.root ?? ""}`, sha256: "0".repeat(64) },
      {
        api: "reports",
        title: "VRM Reports API",
        url: `https://example.test/${SPECS[1]?.root ?? ""}`,
        sha256: "1".repeat(64)
      }
    ]);
  });

  it("fails when a specification root is not pinned", () => {
    expect(() => specSources({ fetchedAt: "2026-12-07", files: [pin("spec/vrm-api/docs/openapi.yaml")] })).toThrow(
      "spec/reports-api/openapi.yaml is not listed in spec/PINNED.json"
    );
  });

  it("generation stops before any analysis when the pins are incomplete", async () => {
    const dir = mkdtempSync(join(tmpdir(), "coverage-matrix-"));
    try {
      mkdirSync(join(dir, "spec"));
      writeFileSync(join(dir, "spec/PINNED.json"), JSON.stringify({ fetchedAt: "2026-12-07", files: [] }));
      await expect(generateCoverageMatrix(dir)).rejects.toThrow("spec/vrm-api/docs/openapi.yaml is not listed");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("coverage policy", () => {
  it("every entry names an operation of the pinned specs and gives a reason", () => {
    const keys = new Set(SPECS.flatMap((spec) => loadOperations(join(ROOT, spec.root), spec.api)).map(operationKey));
    for (const [key, rule] of Object.entries(COVERAGE_POLICY)) {
      expect(keys.has(key), key).toBe(true);
      expect(rule.reason.length, key).toBeGreaterThan(20);
    }
  });
});
