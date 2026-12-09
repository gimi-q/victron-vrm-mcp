/**
 * Tool snapshots: the full listed definition of every tool (name, title, description, input and
 * output schema, annotations) is pinned in test/__toolsnaps__/<tool>.json. Any change fails until
 * reviewed and re-recorded with UPDATE_TOOLSNAPS=1. This catches accidental contract changes
 * (SemVer, ADR-007) and tool-poisoning drift in descriptions.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { listTools } from "./support/catalog.js";

const DIR = join(import.meta.dirname, "__toolsnaps__");
const UPDATE = process.env.UPDATE_TOOLSNAPS === "1";

describe("toolsnaps", async () => {
  const tools = await listTools();
  const files = new Set(
    existsSync(DIR) ? readdirSync(DIR).filter((file) => file.endsWith(".json") && !file.startsWith("_")) : []
  );
  if (UPDATE) mkdirSync(DIR, { recursive: true });

  it.each(tools.map((tool) => [tool.name, tool] as const))("%s matches its snapshot", (name, tool) => {
    const file = join(DIR, `${name}.json`);
    const actual = `${JSON.stringify({ name: tool.name, title: tool.title, description: tool.description, annotations: tool.annotations, inputSchema: tool.inputSchema, outputSchema: tool.outputSchema }, null, 2)}\n`;
    if (UPDATE) {
      writeFileSync(file, actual);
      return;
    }
    expect(existsSync(file), `missing ${file}; review the tool and run UPDATE_TOOLSNAPS=1 npm test`).toBe(true);
    expect(actual, `${name} changed; review the diff and run UPDATE_TOOLSNAPS=1 npm test`).toBe(
      readFileSync(file, "utf8")
    );
  });

  it("has no snapshot for a tool that no longer exists", () => {
    const orphans = [...files].filter((file) => !tools.some((tool) => `${tool.name}.json` === file));
    if (UPDATE) for (const orphan of orphans) rmSync(join(DIR, orphan));
    else expect(orphans, "remove with UPDATE_TOOLSNAPS=1 npm test").toEqual([]);
  });
});
