/**
 * tools/list token budget per toolset (tokens estimated as characters / 4 of the tools array).
 * Figures are recorded in test/__toolsnaps__/_token-budget.json (re-record with UPDATE_TOOLSNAPS=1)
 * so growth shows up in review. "all" is every read toolset; the write tools (ADR-012) are only
 * listed with VRM_WRITE on, so they have their own figure and budget and never count against "all".
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { TOOLSET_NAMES } from "../src/toolsets.js";
import { listTools } from "./support/catalog.js";

const FILE = join(import.meta.dirname, "__toolsnaps__", "_token-budget.json");
export const BUDGET = { default: 6_500, all: 20_000, write: 6_500 } as const;
const WRITE_ON = { VRM_WRITE: "1", VRM_WRITE_SITES: "1" };

const estimate = async (env: Record<string, string>) => Math.ceil(JSON.stringify(await listTools(env)).length / 4);

describe("tools/list token budget", async () => {
  const figures: Record<string, number> = {
    default: await estimate({}),
    all: await estimate({ VRM_TOOLSETS: "all,widgets,location,admin-readonly" })
  };
  for (const toolset of TOOLSET_NAMES) {
    figures[toolset] = await estimate({ VRM_TOOLSETS: toolset, ...(toolset === "write" ? WRITE_ON : {}) });
  }

  it(`default toolsets stay within ${BUDGET.default} tokens`, () => {
    expect(figures.default).toBeLessThanOrEqual(BUDGET.default);
  });

  it(`every toolset together stays within ${BUDGET.all} tokens`, () => {
    expect(figures.all).toBeLessThanOrEqual(BUDGET.all);
  });

  it(`the write tools stay within ${BUDGET.write} tokens and are not part of "all"`, async () => {
    expect(figures.write).toBeLessThanOrEqual(BUDGET.write);
    expect(await estimate({ VRM_TOOLSETS: "all,widgets,location,admin-readonly,write" })).toBe(figures.all);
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
