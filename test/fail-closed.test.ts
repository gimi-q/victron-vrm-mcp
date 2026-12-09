/**
 * Scanner: security filters must fail closed. In the files below, every statement that passes a
 * value through unchanged or returns "nothing found" (return; / return []; / return value; /
 * return undefined;) must sit directly under a `// fail-closed:` comment that says why it is
 * safe. A new pass-through without a reviewed justification fails this test.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");
export const SECURITY_FILTER_FILES = ["src/vrm/sites.ts"];
const PASS_THROUGH = /\breturn(\s+(\[\]|value|undefined))?\s*;/;

describe("security filters fail closed", () => {
  it.each(SECURITY_FILTER_FILES)("%s justifies every pass-through return", (file) => {
    const lines = readFileSync(join(ROOT, file), "utf8").split("\n");
    const unjustified = lines
      .map((line, index) => ({ line, index }))
      .filter(({ line }) => PASS_THROUGH.test(line))
      .filter(({ index }) => !/^\s*\/\/ fail-closed: \S/.test(lines[index - 1] ?? ""))
      .map(({ line, index }) => `${file}:${index + 1}: ${line.trim()}`);
    expect(unjustified).toEqual([]);
  });

  it("the scanner pattern catches the shapes it is meant to", () => {
    for (const bad of ["return;", "  return [];", "return value;", "if (x) return undefined;"])
      expect(PASS_THROUGH.test(bad)).toBe(true);
    for (const good of [
      "return DROP;",
      "return out;",
      "return [value];",
      "return scrubbed === DROP ? null : scrubbed;"
    ]) {
      expect(PASS_THROUGH.test(good)).toBe(false);
    }
  });
});
