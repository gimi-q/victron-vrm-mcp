import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { cell, formatMarkdown, table } from "../../scripts/lib/markdown.js";
import { fraction, renderCoverage } from "../../scripts/lib/render-coverage.js";
import type { Matrix, MatrixRow } from "../../scripts/lib/matrix.js";
import type { HttpMethod, SpecOperation } from "../../scripts/lib/openapi.js";
import type { SpecSource } from "../../scripts/lib/render-coverage.js";

const ROOT = join(import.meta.dirname, "..", "..");

describe("markdown helpers", () => {
  it("escapes pipes and flattens whitespace in a cell", () => {
    expect(cell("  a | b\n\tc  ")).toBe("a \\| b c");
  });

  it("builds a compact table with a delimiter row", () => {
    expect(
      table(
        ["A", "B"],
        [
          ["1", "x|y"],
          ["2", ""]
        ]
      )
    ).toBe("| A | B |\n| --- | --- |\n| 1 | x\\|y |\n| 2 |  |");
  });

  it("formats with the repository Prettier settings (aligned tables)", async () => {
    const formatted = await formatMarkdown("# T\n\n| A | Bee |\n| --- | --- |\n| 1 | 2 |\n", join(ROOT, "docs/x.md"));
    expect(formatted).toBe("# T\n\n| A   | Bee |\n| --- | --- |\n| 1   | 2   |\n");
  });

  it("formats markdown even where no Prettier config applies", async () => {
    expect(await formatMarkdown("#  T\n", "/x.md")).toBe("# T\n");
  });
});

describe("fraction", () => {
  it("rounds the percentage down so 100% means all", () => {
    expect(fraction(199, 200)).toBe("199 of 200 (99%)");
    expect(fraction(2, 3)).toBe("2 of 3 (66%)");
    expect(fraction(3, 3)).toBe("3 of 3 (100%)");
    expect(fraction(0, 5)).toBe("0 of 5 (0%)");
  });

  it("handles an empty set", () => {
    expect(fraction(0, 0)).toBe("0 of 0");
  });
});

describe("renderCoverage", () => {
  const op = (api: SpecOperation["api"], method: HttpMethod, path: string, deprecated = false): SpecOperation => ({
    api,
    method,
    path,
    operationId: undefined,
    summary: `Summary of ${path}`,
    deprecated
  });
  const row = (operation: SpecOperation, rest: Partial<MatrixRow>): MatrixRow => ({
    operation,
    read: true,
    status: "not-yet",
    tools: [],
    reason: undefined,
    ...rest
  });
  const sources: SpecSource[] = [
    { api: "vrm", title: "VRM API v2", url: "https://example.test/vrm.yaml", sha256: "a".repeat(64) },
    { api: "reports", title: "VRM Reports API", url: "https://example.test/reports", sha256: "b".repeat(64) }
  ];
  const rows: MatrixRow[] = [
    row(op("vrm", "GET", "/users/me"), { status: "covered", tools: ["vrm_a", "vrm_b"] }),
    row(op("vrm", "GET", "/old", true), { status: "excluded", reason: "Gone | soon" }),
    row(op("vrm", "GET", "/later"), {}),
    row(op("vrm", "PUT", "/write"), { read: false, status: "excluded", reason: "Writes data" }),
    row(op("reports", "GET", "/download"), { status: "covered", tools: ["vrm_dl"] })
  ];

  const render = (matrix: Partial<Matrix> = {}) =>
    renderCoverage({
      matrix: { rows, outside: [], withoutOperations: [], ...matrix },
      sources,
      fetchedAt: "2026-12-07"
    });

  it("states the sources with fetch date and hash", () => {
    const text = render();
    expect(text).toContain(`| VRM API v2 | <https://example.test/vrm.yaml> | 2026-12-07 | \`${"a".repeat(64)}\` |`);
    expect(text).toContain("Unofficial project, not affiliated with or endorsed by Victron Energy.");
    expect(text.endsWith("\n")).toBe(true);
  });

  it("summarises reads and writes per specification and the in-scope coverage", () => {
    const text = render();
    expect(text).toContain("| VRM API v2 | 3 | 1 | 1 | 1 | 1 |");
    expect(text).toContain("| VRM Reports API | 1 | 1 | 0 | 0 | 0 |");
    expect(text).toContain("Read operations covered, of those not excluded by policy: 2 of 3 (66%).");
  });

  it("lists every operation under its specification with status and tools or reason", () => {
    const text = render();
    expect(text).toContain("| GET | `/users/me` | Summary of /users/me | covered | `vrm_a`, `vrm_b` |");
    expect(text).toContain(
      "| GET | `/old` | Summary of /old (deprecated in the spec) | excluded by policy | Gone \\| soon |"
    );
    expect(text).toContain("| GET | `/later` | Summary of /later | not yet |  |");
    expect(text).toContain("| PUT | `/write` | Summary of /write | excluded by policy | Writes data |");
    const reports = text.slice(text.indexOf("## VRM Reports API"));
    expect(reports).toContain("| GET | `/download` | Summary of /download | covered | `vrm_dl` |");
    expect(reports).not.toContain("/users/me");
  });

  it("says None. when there are no outside calls and no tools without operations", () => {
    const text = render();
    const outside = text.slice(text.indexOf("## Tool calls outside"), text.indexOf("## Tools with no detected"));
    expect(outside.trim().endsWith("None.")).toBe(true);
    expect(text.trim().endsWith("None.")).toBe(true);
  });

  it("renders the whole page (snapshot: headings, prose and table headers)", () => {
    expect(render()).toMatchSnapshot();
    expect(
      render({
        outside: [{ tool: "vrm_fw", endpoint: { host: "api", method: "GET", path: "/firmwares" } }],
        withoutOperations: ["vrm_x"]
      })
    ).toMatchSnapshot();
  });

  it("tabulates outside calls and lists tools without operations", () => {
    const text = render({
      outside: [{ tool: "vrm_fw", endpoint: { host: "api", method: "GET", path: "/firmwares" } }],
      withoutOperations: ["vrm_x", "vrm_y"]
    });
    expect(text).toContain("| Tool | Method | Path |");
    expect(text).toContain("| `vrm_fw` | GET | `/firmwares` |");
    expect(text).toContain("- `vrm_x`\n- `vrm_y`\n");
  });
});
