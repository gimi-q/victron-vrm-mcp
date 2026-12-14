import { describe, expect, it } from "vitest";
import {
  DEFAULT_TOOLSETS,
  TOOLSETS,
  TOOLSET_NAMES,
  UnknownToolError,
  compareTools,
  isToolsetName,
  resolveToolsets,
  selectTools
} from "./toolsets.js";
import type { SelectableTool } from "./toolsets.js";

const tool = (name: string, toolset: SelectableTool["toolset"], readOnlyHint?: boolean | "unset"): SelectableTool => ({
  name,
  toolset,
  annotations: readOnlyHint === "unset" ? {} : { readOnlyHint: readOnlyHint ?? true }
});

describe("toolset catalogue", () => {
  it("defaults to core + composites", () => {
    expect(DEFAULT_TOOLSETS).toEqual(["core", "composites"]);
  });

  it("marks widgets, location, admin-readonly and write as opt-in", () => {
    expect(TOOLSET_NAMES.filter((name) => TOOLSETS[name].optIn)).toEqual([
      "widgets",
      "location",
      "admin-readonly",
      "write"
    ]);
  });

  it("recognises names", () => {
    expect(isToolsetName("dess")).toBe(true);
    expect(isToolsetName("all")).toBe(false);
  });
});

describe("resolveToolsets", () => {
  it("expands all without opt-in toolsets and keeps canonical order", () => {
    expect(resolveToolsets(["all"])).toEqual([
      "core",
      "composites",
      "stats",
      "alarms",
      "diagnostics",
      "dess",
      "reports",
      "fleet"
    ]);
    expect(resolveToolsets(["location", "core"])).toEqual(["core", "location"]);
    expect(resolveToolsets(["all", "widgets"])).toContain("widgets");
    expect(resolveToolsets([])).toEqual([]);
  });
});

describe("selectTools", () => {
  const all = [
    tool("vrm_b", "core"),
    tool("vrm_z", "stats"),
    tool("vrm_a", "core"),
    tool("vrm_w", "widgets"),
    tool("vrm_write", "core", false),
    tool("vrm_unknown", "core", "unset")
  ];

  it("filters by toolset and sorts by toolset then name", () => {
    expect(
      selectTools(all, { toolsets: ["core", "stats"], tools: undefined, readOnly: true }).map((t) => t.name)
    ).toEqual(["vrm_a", "vrm_b", "vrm_z"]);
  });

  it("fails closed in read-only mode: only readOnlyHint true passes", () => {
    expect(selectTools(all, { toolsets: ["core"], tools: undefined, readOnly: false }).map((t) => t.name)).toEqual([
      "vrm_a",
      "vrm_b",
      "vrm_unknown",
      "vrm_write"
    ]);
  });

  it("VRM_TOOLS is an exact allowlist across toolsets", () => {
    expect(selectTools(all, { toolsets: [], tools: ["vrm_w", "vrm_a"], readOnly: true }).map((t) => t.name)).toEqual([
      "vrm_a",
      "vrm_w"
    ]);
  });

  it("rejects unknown names in VRM_TOOLS", () => {
    expect(() => selectTools(all, { toolsets: [], tools: ["vrm_a", "vrm_nope", "vrm_typo"], readOnly: true })).toThrow(
      new UnknownToolError('Unknown tool in VRM_TOOLS: vrm_nope, vrm_typo. Run "vrm-mcp tools --all" to list names.')
    );
  });

  it("compareTools is a total order", () => {
    expect(compareTools(tool("vrm_a", "core"), tool("vrm_a", "core"))).toBe(0);
    expect(compareTools(tool("vrm_b", "core"), tool("vrm_a", "core"))).toBe(1);
    expect(compareTools(tool("vrm_a", "stats"), tool("vrm_z", "core"))).toBeGreaterThan(0);
  });
});
