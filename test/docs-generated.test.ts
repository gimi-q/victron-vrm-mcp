/**
 * Generated documents must match their generators. When this fails, run `npm run docs:generate`
 * and review the diff: for docs/API-COVERAGE.md it shows which operations a change covered.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { OUTPUT as CONFIG_OUTPUT, generateConfiguration } from "../scripts/config-doc.js";
import { OUTPUT as COVERAGE_OUTPUT, generateCoverageMatrix } from "../scripts/coverage-matrix.js";
import { README, OUTPUT as TOOLS_OUTPUT, generateReadme, generateToolsDoc } from "../scripts/tools-doc.js";

const ROOT = join(import.meta.dirname, "..");
const UPDATE = process.env.UPDATE_DOCS === "1";

async function check(file: string, generate: () => Promise<string>): Promise<void> {
  const generated = await generate();
  const path = join(ROOT, file);
  if (UPDATE) writeFileSync(path, generated);
  expect(readFileSync(path, "utf8"), `${file} is stale: run npm run docs:generate`).toBe(generated);
}

describe("generated documentation", () => {
  it("docs/CONFIGURATION.md matches src/config.ts", async () => {
    await check(CONFIG_OUTPUT, generateConfiguration);
  });

  it("docs/TOOLS.md matches the tool registry", async () => {
    await check(TOOLS_OUTPUT, generateToolsDoc);
  });

  it("the README tool table matches the tool registry", async () => {
    await check(README, () => generateReadme(readFileSync(join(ROOT, README), "utf8")));
  });

  it("docs/API-COVERAGE.md matches the pinned specs and the tool registry", async () => {
    await check(COVERAGE_OUTPUT, generateCoverageMatrix);
  }, 120_000);
});
