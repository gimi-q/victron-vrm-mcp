/**
 * tools/list token budget per toolset (tokens estimated as characters / 4 of the tools array).
 * Figures are recorded in test/__toolsnaps__/_token-budget.json (re-record with UPDATE_TOOLSNAPS=1)
 * so growth shows up in review.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TOOLSET_NAMES } from "../src/toolsets.js";
import { listTools } from "./support/catalog.js";

const FILE = join(import.meta.dirname, "__toolsnaps__", "_token-budget.json");
export const BUDGET = { default: 6_500, all: 20_000 } as const;

const estimate = async (env: Record<string, string>) => Math.ceil(JSON.stringify(await listTools(env)).length / 4);

describe("tools/list token budget", async () => {
  const figures: Record<string, number> = {
    default: await estimate({}),
    all: await estimate({ VRM_TOOLSETS: "all,widgets,location,admin-readonly" })
  };
  for (const toolset of TOOLSET_NAMES) figures[toolset] = await estimate({ VRM_TOOLSETS: toolset });

  it(`default toolsets stay within ${BUDGET.default} tokens`, () => {
    expect(figures.default).toBeLessThanOrEqual(BUDGET.default);
  });

  it(`every toolset together stays within ${BUDGET.all} tokens`, () => {
    expect(figures.all).toBeLessThanOrEqual(BUDGET.all);
  });

  it("matches the recorded figures", () => {
    const recorded = `${JSON.stringify(figures, null, 2)}\n`;
    if (process.env.UPDATE_TOOLSNAPS === "1") writeFileSync(FILE, recorded);
    else
      expect(
        existsSync(FILE) ? readFileSync(FILE, "utf8") : "(missing)",
        "re-record with UPDATE_TOOLSNAPS=1 npm test"
      ).toBe(recorded);
  });
});
