/**
 * Argument schemas with completion for prompts (completion/complete, ref/prompt). The resource
 * template's idSite completion uses the same completeSiteIds (src/mcp/sites.ts).
 *
 * Prompt arguments travel as strings, so every schema here is a string schema. The SDK's
 * completable() marks the schema object it is given, so each builder returns a new schema: build
 * them per server, never share one between servers.
 *
 * Runtime-agnostic: no Node imports.
 */
import { completable } from "@modelcontextprotocol/server";
import * as z from "zod";
import { PRESETS } from "../time.js";
import { STATS_TYPES } from "../vrm/endpoints/stats.js";
import { completeSiteIds } from "./sites.js";
import type { ExtrasContext } from "./context.js";

/** Stats types a report can ask for without attribute codes (custom needs them). */
export const REPORT_STATS_TYPES = STATS_TYPES.filter((type) => type !== "custom");

/** Values that start with what was typed, ignoring case and surrounding spaces, in list order. */
export function completeEnum<T extends string>(values: readonly T[]): (partial: string) => T[] {
  return (partial) => {
    const prefix = partial.trim().toLowerCase();
    return values.filter((value) => value.startsWith(prefix));
  };
}

export function siteIdArg(context: ExtrasContext) {
  return completable(
    z
      .string()
      .regex(/^\d{1,15}$/, "must be a positive integer site id")
      .describe("Site id (idSite) from vrm_list_installations"),
    (value) => completeSiteIds(context, value)
  );
}

export function presetArg(description: string) {
  return completable(z.enum(PRESETS).describe(description), completeEnum(PRESETS)).optional();
}

export function statsTypeArg(description: string) {
  return completable(z.enum(REPORT_STATS_TYPES).describe(description), completeEnum(REPORT_STATS_TYPES)).optional();
}

/** An optional whole number in [min, max], sent as a string. */
export function intArg(min: number, max: number, description: string) {
  return z
    .string()
    .regex(/^\d{1,6}$/, "must be a whole number")
    .refine((value) => Number(value) >= min && Number(value) <= max, `must be between ${min} and ${max}`)
    .optional()
    .describe(description);
}
