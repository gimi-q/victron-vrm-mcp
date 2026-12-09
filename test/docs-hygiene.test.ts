/**
 * Documentation hygiene, across every Markdown file and every file published to a directory:
 * - plain ASCII hyphens only: no en or em dashes (house style for everything written here)
 * - never the unscoped `npx victron-vrm-mcp`: that npm name belongs to another author (ADR-003)
 * - the "unofficial, not affiliated with Victron Energy" notice on every page that introduces
 *   the project
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
const SKIP_DIRS = new Set(["node_modules", "dist", "coverage", "reports", ".stryker-tmp", ".git", "__toolsnaps__"]);
/** Third-party bytes we must not edit. */
const SKIP_PATHS = new Set(["spec/vrm-api", "spec/reports-api", "spec/schemas", "test/fixtures"]);

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    const rel = relative(ROOT, path).split("\\").join("/");
    if (entry.isDirectory()) return SKIP_DIRS.has(entry.name) || SKIP_PATHS.has(rel) ? [] : walk(path);
    return [rel];
  });
}

const ALL = walk(ROOT);
const PROSE = ALL.filter(
  (file) =>
    file.endsWith(".md") ||
    file.startsWith(".github/") ||
    ["manifest.json", "server.json", "gemini-extension.json", "glama.json", "Dockerfile", "lychee.toml"].includes(file)
);
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

// Written as escapes so this file stays ASCII.
const DASHES = /[\u2013\u2014]/;
const UNSCOPED = /\bnpx\s+(?:-y\s+|--yes\s+)?victron-vrm-mcp\b/;
const NOTICE = /\bunofficial\b[\s\S]{0,80}\bnot affiliated with\b[\s\S]{0,40}\bVictron Energy\b/i;

describe("documentation hygiene", () => {
  it("scans the documentation, workflows and listings", () => {
    expect(PROSE).toEqual(
      expect.arrayContaining(["README.md", "docs/ARCHITECTURE.md", ".github/workflows/ci.yml", "manifest.json"])
    );
    expect(PROSE.some((file) => file.startsWith("spec/vrm-api/"))).toBe(false);
  });

  it("uses no en or em dashes", () => {
    const offenders = PROSE.filter((file) => DASHES.test(read(file)));
    expect(offenders).toEqual([]);
  });

  it("never tells anyone to run the unscoped package", () => {
    expect(PROSE.filter((file) => UNSCOPED.test(read(file)))).toEqual([]);
  });

  it("says the project is unofficial on every introducing page", () => {
    const pages = [
      "README.md",
      "SECURITY.md",
      "docs/PRIVACY.md",
      "docs/ARCHITECTURE.md",
      "docs/CONFIGURATION.md",
      "docs/API-COVERAGE.md",
      "llms-install.md"
    ];
    expect(pages.filter((file) => !NOTICE.test(read(file)))).toEqual([]);
  });

  it("the patterns catch what they are meant to", () => {
    expect(DASHES.test("a \u2014 b")).toBe(true);
    expect(DASHES.test("a \u2013 b")).toBe(true);
    expect(DASHES.test("a - b")).toBe(false);
    expect(UNSCOPED.test("npx -y victron-vrm-mcp")).toBe(true);
    expect(UNSCOPED.test("npx --yes victron-vrm-mcp")).toBe(true);
    expect(UNSCOPED.test("npx -y @gimi-q/victron-vrm-mcp")).toBe(false);
    expect(NOTICE.test("Unofficial. Not affiliated with or endorsed by Victron Energy.")).toBe(true);
    expect(NOTICE.test("Not affiliated with Victron Energy.")).toBe(false);
  });
});
