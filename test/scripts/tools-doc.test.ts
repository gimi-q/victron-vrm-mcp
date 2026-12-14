import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  README_END,
  README_START,
  LIVE_CHECKS,
  bounds,
  coverageGate,
  describeType,
  endMarker,
  generateReadme,
  generateToolsDoc,
  readBadgeFacts,
  renderBadges,
  renderSummary,
  startMarker,
  hintNames,
  registeredTools,
  renderReadmeTable,
  renderTools,
  requiredText,
  spliceReadme
} from "../../scripts/tools-doc.js";
import { READ_ONLY_ANNOTATIONS } from "../../src/registry.js";
import { TOOLSETS, TOOLSET_NAMES } from "../../src/toolsets.js";
import type { ToolDoc } from "../../scripts/tools-doc.js";

const SNAPS = join(import.meta.dirname, "..", "__toolsnaps__");

const tool = (extra: Partial<ToolDoc> = {}): ToolDoc => ({
  name: "vrm_b",
  title: "Bee",
  description: "Gets a bee.",
  toolset: "stats",
  annotations: READ_ONLY_ANNOTATIONS,
  input: {},
  output: {},
  ...extra
});

describe("bounds", () => {
  it("states both ends, one end, or nothing", () => {
    expect(bounds(1, 5, " chars")).toBe(", 1 to 5 chars");
    expect(bounds(1, undefined)).toBe(", at least 1");
    expect(bounds(undefined, 9, " items")).toBe(", at most 9 items");
    expect(bounds(undefined, undefined, "", 0)).toBe(", over 0");
    expect(bounds(undefined, 9, "", 0)).toBe(", over 0, at most 9");
    expect(bounds(undefined, undefined)).toBe("");
  });
});

describe("describeType", () => {
  it("lists enum values as code, including non-strings", () => {
    expect(describeType({ type: "string", enum: ["a", "b"] })).toBe("`a`, `b`");
    expect(describeType({ enum: [1, true] })).toBe("`1`, `true`");
  });

  it("describes arrays by their items and size", () => {
    expect(describeType({ type: "array", items: { type: "string", maxLength: 64 }, minItems: 1, maxItems: 20 })).toBe(
      "list of string, at most 64 chars, 1 to 20 items"
    );
    expect(describeType({ type: "array" })).toBe("list of any");
  });

  it("describes strings, integers and numbers with their limits", () => {
    expect(describeType({ type: "string", minLength: 1, maxLength: 200 })).toBe("string, 1 to 200 chars");
    expect(describeType({ type: "integer", exclusiveMinimum: 0 })).toBe("integer, over 0");
    expect(describeType({ type: "number", minimum: 0, maximum: 1 })).toBe("number, 0 to 1");
  });

  it("falls back to the bare type, or any", () => {
    expect(describeType({ type: "boolean" })).toBe("boolean");
    expect(describeType({ type: "boolean", minimum: 0, maximum: 1 })).toBe("boolean");
    expect(describeType({})).toBe("any");
  });
});

describe("requiredText", () => {
  it("says yes, no, or no with the default", () => {
    expect(requiredText("a", {}, ["a"])).toBe("yes");
    expect(requiredText("a", {}, [])).toBe("no");
    expect(requiredText("a", { default: "summary" }, [])).toBe("no (default `summary`)");
    expect(requiredText("a", { default: false }, [])).toBe("no (default `false`)");
    expect(requiredText("a", { default: [] }, [])).toBe("no (default `[]`)");
    expect(requiredText("a", { default: { unit: "W" } }, [])).toBe('no (default `{"unit":"W"}`)');
  });
});

describe("hintNames", () => {
  it("lists only the hints that are true, in a fixed order", () => {
    expect(hintNames(READ_ONLY_ANNOTATIONS)).toEqual(["readOnlyHint", "idempotentHint", "openWorldHint"]);
    expect(hintNames({ destructiveHint: true, readOnlyHint: false })).toEqual(["destructiveHint"]);
    expect(hintNames({})).toEqual([]);
  });
});

describe("renderTools", () => {
  it("renders inputs, result fields and annotations; skips empty toolsets", () => {
    const page = renderTools([
      tool({
        name: "vrm_a",
        toolset: "core",
        annotations: {},
        input: { properties: { idSite: { type: "integer", description: "Site" } }, required: ["idSite"] },
        output: { properties: { sites: {} } }
      }),
      tool(),
      tool({ name: "vrm_c", input: { properties: { all: { type: "boolean" } } } })
    ]);
    expect(page).toContain("| `all` | boolean | no |  |");
    expect(page).toContain("The server has 3 tools in 12 toolsets");
    expect(page).not.toContain("The `write` toolset is listed only when");
    expect(page).toContain("it exposes the 1 tools of the default toolsets");
    expect(page).toContain("Annotations: none true. Result: `{ data, meta }`; `data` has `sites`.");
    expect(page).toContain("| `idSite` | integer | yes | Site |");
    expect(page).toContain("Result: `{ data, meta }`.\n\nNo inputs.");
    expect(page).toContain("## `core`");
    expect(page).toContain("## `stats`");
    expect(page).not.toContain("## `widgets`");
    expect(page).toContain("## Checked against live data");
    expect(page).not.toContain("not yet been");
    expect(page.indexOf("### `vrm_a`")).toBeLessThan(page.indexOf("### `vrm_b`"));
  });

  it("explains the write toolset once a tool is not read-only", () => {
    const page = renderTools([
      tool(),
      tool({ name: "vrm_set_x", toolset: "write", annotations: { readOnlyHint: false } })
    ]);
    expect(page).toContain(
      "The `write` toolset is listed only when `VRM_WRITE=1` and `VRM_WRITE_SITES` are set. Each write shows a human the exact change and runs only after they approve it; `dry_run: true` previews it without asking. See [ADR-012](adr/ADR-012-write-tier.md)."
    );
    expect(page).toContain("## `write`");
  });

  it("lays out the page: header, toolset table, live checks, then one section per tool", () => {
    const page = renderTools([
      tool({ name: "vrm_a", toolset: "core" }),
      tool({ name: "vrm_c", input: { properties: { days: { type: "integer", minimum: 1 } }, required: ["days"] } }),
      tool()
    ]);
    expect(
      page.startsWith(
        "# Tools\n\n<!-- Generated by scripts/tools-doc.ts from the tool registry. Do not edit by hand: run `npm run docs:generate`. -->\n\n" +
          "Unofficial project, not affiliated with or endorsed by Victron Energy.\n\nThe server has 3 tools"
      )
    ).toBe(true);
    expect(page).toContain(
      '\n\nEvery result is `{ data, meta }`. `meta` says whether the answer came from the demo account, when VRM produced it, and whether it was cached or stale. Errors are tool results with `isError: true`, a readable text block and a JSON text block `{"error": ...}` (code, HTTP status, retryable, seconds to wait, hint, next tool); they carry no `structuredContent`.\n\n## Toolsets\n\n| Toolset | Default | Opt-in | Tools | Contents |\n'
    );
    expect(page).toContain(`| \`core\` | yes | no | \`vrm_a\` | ${TOOLSETS.core.description} |`);
    expect(page).toContain(`| \`stats\` | no | no | \`vrm_b\`, \`vrm_c\` | ${TOOLSETS.stats.description} |`);
    expect(page).toContain(`| \`widgets\` | no | yes |  | ${TOOLSETS.widgets.description.replaceAll("|", "\\|")} |`);
    expect(page).toContain(
      `## Checked against live data\n\n${LIVE_CHECKS.map((line) => `- ${line}`).join("\n")}\n\n## \`core\``
    );
    expect(page).toContain(
      "### `vrm_b`\n\n**Bee.** Gets a bee.\n\nAnnotations: `readOnlyHint`, `idempotentHint`, `openWorldHint`. Result: `{ data, meta }`.\n\nNo inputs."
    );
    expect(page).toContain(
      "| Input | Type | Required | Description |\n| --- | --- | --- | --- |\n| `days` | integer, at least 1 | yes |  |"
    );
    expect(page.endsWith("| `days` | integer, at least 1 | yes |  |\n")).toBe(true);
  });

  it("lists every result field of a tool", () => {
    const page = renderTools([tool({ output: { properties: { idSite: {}, name: {} } } })]);
    expect(page).toContain("Result: `{ data, meta }`; `data` has `idSite`, `name`.");
  });

  it("covers every registered tool and toolset", () => {
    const tools = registeredTools();
    const page = renderTools(tools);
    for (const { name } of tools) expect(page).toContain(`### \`${name}\``);
    for (const name of TOOLSET_NAMES) expect(page).toContain(`| \`${name}\` |`);
    expect(page).not.toMatch(/[\u2013\u2014]/u);
  });
});

describe("registeredTools", () => {
  it("documents the input schema that tools/list lists, for every tool", () => {
    const tools = registeredTools();
    expect(tools.length).toBeGreaterThan(0);
    for (const { name, input } of tools) {
      const snapshot = JSON.parse(readFileSync(join(SNAPS, `${name}.json`), "utf8")) as { inputSchema: unknown };
      expect({ name, input }).toEqual({ name, input: snapshot.inputSchema });
    }
  });
});

describe("renderReadmeTable", () => {
  it("marks tools of default toolsets and keeps tools/list order", () => {
    const table = renderReadmeTable([tool({ name: "vrm_z", toolset: "core" }), tool()]);
    const lines = table.split("\n");
    expect(lines[0]).toBe("| Tool | Toolset | Title |");
    expect(TOOLSETS.core.default).toBe(true);
    expect(lines[2]).toBe("| `vrm_z` | core (default) | Bee |");
    expect(lines[3]).toBe("| `vrm_b` | stats | Bee |");
  });
});

describe("spliceReadme", () => {
  const readme = `# R\n\n${README_START}\nold\n${README_END}\n\nafter\n`;

  it("replaces only the text between the markers", () => {
    expect(spliceReadme(readme, "| new |\n")).toBe(`# R\n\n${README_START}\n\n| new |\n\n${README_END}\n\nafter\n`);
  });

  it("fails when a marker is missing or the markers are out of order", () => {
    const message = `README.md needs "${README_START}" followed by "${README_END}"`;
    expect(() => spliceReadme("# R\n", "x")).toThrow(message);
    expect(() => spliceReadme(`${README_START}\n`, "x")).toThrow(message);
    expect(() => spliceReadme(`${README_END}\n`, "x")).toThrow(message);
    expect(() => spliceReadme(`${README_END}\n${README_START}\n`, "x")).toThrow(message);
  });
});

describe("generated README blocks", () => {
  it("splices a named block and leaves the others alone", () => {
    const readme = `${startMarker("badges")}\nold\n${endMarker("badges")}\n${README_START}\nkeep\n${README_END}\n`;
    const out = spliceReadme(readme, "new", "badges");
    expect(out).toContain(`${startMarker("badges")}\n\nnew\n\n${endMarker("badges")}`);
    expect(out).toContain(`${README_START}\nkeep\n${README_END}`);
    expect(() => spliceReadme(readme, "x", "summary")).toThrow(`README.md needs "${startMarker("summary")}"`);
  });

  it("takes the lowest of the four coverage thresholds and refuses a missing one", () => {
    expect(coverageGate({ statements: 100, branches: 95, functions: 100, lines: 99 })).toBe(95);
    const message = "vitest.config.ts must set numeric statements, branches, functions and lines thresholds";
    expect(() => coverageGate(undefined)).toThrow(message);
    expect(() => coverageGate({ statements: 100, branches: 100, functions: 100 })).toThrow(message);
    expect(() => coverageGate({ statements: 100, branches: "100", functions: 100, lines: 100 })).toThrow(message);
  });

  it("escapes shields.io separators in badge parts", () => {
    expect(renderBadges({ coverageGate: 90, license: "MIT", nodeRange: ">=22" }).split("\n")).toEqual([
      "![coverage gate: 90%](https://img.shields.io/badge/coverage%20gate-90%25-2f7d32)",
      "![license: MIT](https://img.shields.io/badge/license-MIT-blue)",
      "![node: >=22](https://img.shields.io/badge/node-%3E%3D22-blue)"
    ]);
    expect(renderBadges({ coverageGate: 1, license: "Apache-2.0", nodeRange: "a_b" })).toContain(
      "badge/license-Apache--2.0-blue"
    );
    expect(renderBadges({ coverageGate: 1, license: "MIT", nodeRange: "a_b" })).toContain("badge/node-a__b-blue");
  });

  it("reads the badge facts from the files that enforce them", async () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "package.json"), "utf8")) as {
      license: string;
      engines: { node: string };
    };
    expect(await readBadgeFacts()).toEqual({ coverageGate: 100, license: pkg.license, nodeRange: pkg.engines.node });
  });

  it("counts tools and the default ones, and says read-only only when every tool is", () => {
    const readOnly = renderSummary([tool({ toolset: "core" }), tool()]);
    expect(readOnly).toMatch(
      /^2 tools, all read-only\. The default toolsets \(`core` and `composites`\) expose 1 of them;/
    );
    const write = tool({ annotations: { readOnlyHint: false } });
    expect(renderSummary([write])).toMatch(
      /^1 tools: 0 read-only, and 1 opt-in write tools that are listed only with `VRM_WRITE` and ask a human to approve each change\. /
    );
    expect(renderSummary([tool(), write, write])).toMatch(/^3 tools: 1 read-only, and 2 opt-in write tools /);
  });

  it("refuses a vitest config without coverage thresholds with the threshold message", async () => {
    const message = "vitest.config.ts must set numeric statements, branches, functions and lines thresholds";
    for (const config of ["export default {};", "export default { test: {} };"]) {
      const dir = mkdtempSync(join(tmpdir(), "tools-doc-"));
      try {
        writeFileSync(join(dir, "vitest.config.ts"), config);
        writeFileSync(join(dir, "package.json"), JSON.stringify({ license: "MIT", engines: { node: ">=22" } }));
        await expect(readBadgeFacts(dir)).rejects.toThrow(message);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("generates the three README blocks and leaves the prose alone", async () => {
    const block = (name: "badges" | "summary" | "tools") => `${startMarker(name)}\nold\n${endMarker(name)}`;
    const readme = `# R\n\n${block("badges")}\n\nProse.\n\n${block("summary")}\n\n${block("tools")}\n`;
    const out = await generateReadme(readme);
    const tools = registeredTools();
    expect(out).not.toContain("old");
    expect(out).toContain("Prose.");
    expect(out).toContain(`${startMarker("badges")}\n\n![coverage gate: 100%]`);
    expect(out).toContain(
      `${startMarker("summary")}\n\n${String(tools.length)} tools: 34 read-only, and 10 opt-in write tools that are listed only with`
    );
    expect(out).toMatch(
      new RegExp(
        `${startMarker("tools").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\n\\n\\| Tool +\\| Toolset +\\| Title +\\|`,
        "u"
      )
    );
    for (const { name } of tools) expect(out).toContain(`| \`${name}\``);
  });

  it("generates the tools page for every registered tool, formatted", async () => {
    const page = await generateToolsDoc();
    expect(page.startsWith("# Tools\n\n")).toBe(true);
    for (const { name } of registeredTools()) expect(page).toContain(`### \`${name}\``);
    expect(page).toMatch(/^\| Toolset +\| Default \| Opt-in \|/mu);
  });

  it("the README states no hand-written test count", () => {
    const readme = readFileSync(join(import.meta.dirname, "..", "..", "README.md"), "utf8");
    expect(readme).not.toMatch(/badge\/tests-/);
    expect(readme).not.toMatch(/\b\d{1,3},\d{3} (tests|passing)\b/);
  });
});
