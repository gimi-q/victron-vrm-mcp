/**
 * Payloads of the reference resources. Each is generated from the code that defines the behaviour
 * (the stats enums and range limits, the toolset map and tool registry, the VRM data-attribute
 * catalogue), so the reference cannot drift from what the tools accept.
 *
 * Runtime-agnostic: no Node imports.
 */
import * as z from "zod";
import { MAX_SPAN_BY_INTERVAL, PERIODS } from "../dto/stats.js";
import { unitFromFormat } from "../dto/vrm-fields.js";
import { DAY_MS, PRESETS } from "../time.js";
import { TOOLSETS, TOOLSET_NAMES, compareTools } from "../toolsets.js";
import { effectiveAnnotations } from "../registry.js";
import { OVERALL_STATS_TYPES, STATS_INTERVALS, STATS_TYPES } from "../vrm/endpoints/stats.js";
import { isEnabled } from "./context.js";
import type { ExtrasContext } from "./context.js";
import type { DataAttributeEntry } from "../vrm/endpoints/diagnostics.js";
import type { Preset } from "../time.js";

// ---------------------------------------------------------------------------------------------
// vrm://reference/stats
// ---------------------------------------------------------------------------------------------

/** What each preset covers, in the site's own time zone (src/time.ts resolvePreset). */
export const PRESET_MEANINGS: Readonly<Record<Preset, string>> = {
  today: "From local midnight today until now",
  yesterday: "The whole previous local day",
  last7d: "From local midnight six days ago until now (7 calendar days including today)",
  thisMonth: "From the 1st of this month, local midnight, until now",
  lastMonth: "The whole previous calendar month"
};

/** Facts about stats types that the tools enforce or that were checked live; others have none. */
export const STATS_TYPE_NOTES: Readonly<Partial<Record<(typeof STATS_TYPES)[number], string>>> = {
  live_feed: "VRM's default type",
  kwh: "Energy counters in kWh",
  custom: "Requires attributeCodes, e.g. bs (battery state of charge) or Pdc",
  forecast: "Solar and consumption forecasts, e.g. the solar_yield_forecast and vrm_consumption_fc series"
};

export const StatsReference = z.object({
  stats: z.object({
    tool: z.string(),
    types: z.array(z.object({ type: z.string(), note: z.string().nullable() })),
    intervals: z.array(z.object({ interval: z.string(), maxRangeDays: z.int() })),
    presets: z.array(z.object({ preset: z.string(), covers: z.string() })),
    times: z.string()
  }),
  overallStats: z.object({ tool: z.string(), types: z.array(z.string()), periods: z.array(z.string()) }),
  units: z.string()
});
export type StatsReference = z.infer<typeof StatsReference>;

export function statsReference(): StatsReference {
  return {
    stats: {
      tool: "vrm_get_stats",
      types: STATS_TYPES.map((type) => ({ type, note: STATS_TYPE_NOTES[type] ?? null })),
      intervals: STATS_INTERVALS.map((interval) => ({
        interval,
        maxRangeDays: Math.round(MAX_SPAN_BY_INTERVAL[interval] / DAY_MS)
      })),
      presets: PRESETS.map((preset) => ({ preset, covers: PRESET_MEANINGS[preset] })),
      times: "start and end are Unix seconds; presets are resolved in the site's time zone."
    },
    overallStats: { tool: "vrm_get_overall_stats", types: [...OVERALL_STATS_TYPES], periods: [...PERIODS] },
    units:
      "Values are in each attribute code's VRM unit (W, V, A, %, kWh). Look codes up in vrm://reference/attribute-codes."
  };
}

// ---------------------------------------------------------------------------------------------
// vrm://reference/toolsets
// ---------------------------------------------------------------------------------------------

export const ToolsetMap = z.object({
  enabledTools: z.int(),
  totalTools: z.int(),
  howToEnable: z.string(),
  toolsets: z.array(
    z.object({
      name: z.string(),
      description: z.string(),
      default: z.boolean(),
      optIn: z.boolean(),
      tools: z.array(z.object({ name: z.string(), title: z.string(), enabled: z.boolean() }))
    })
  )
});
export type ToolsetMap = z.infer<typeof ToolsetMap>;

export function toolsetMap(context: ExtrasContext): ToolsetMap {
  const tools = context.host.queued
    .map((def) => ({ ...def, annotations: effectiveAnnotations(def) }))
    .toSorted(compareTools)
    .map((def) => ({ name: def.name, title: def.title, toolset: def.toolset, enabled: isEnabled(context, def.name) }));
  return {
    enabledTools: tools.filter((tool) => tool.enabled).length,
    totalTools: tools.length,
    howToEnable:
      "The operator sets VRM_TOOLSETS (comma list; all = every toolset that is not opt-in) or VRM_TOOLS (exact tool names).",
    toolsets: TOOLSET_NAMES.map((name) => ({
      name,
      ...TOOLSETS[name],
      tools: tools
        .filter((tool) => tool.toolset === name)
        .map((tool) => ({ name: tool.name, title: tool.title, enabled: tool.enabled }))
    }))
  };
}

// ---------------------------------------------------------------------------------------------
// vrm://reference/attribute-codes
// ---------------------------------------------------------------------------------------------

export const AttributeCatalogue = z.object({
  count: z.int(),
  attributes: z.array(
    z.object({
      id: z.int(),
      code: z.string().nullable(),
      description: z.string().nullable(),
      unit: z.string().nullable(),
      dataType: z.string().nullable()
    })
  )
});
export type AttributeCatalogue = z.infer<typeof AttributeCatalogue>;

export function toAttributeCatalogue(entries: readonly DataAttributeEntry[]): AttributeCatalogue {
  const attributes = entries
    .map((entry) => ({
      id: entry.idDataAttribute,
      code: entry.code ?? null,
      description: entry.description ?? null,
      unit: unitFromFormat(entry.formatWithUnit),
      dataType: entry.dataType ?? null
    }))
    .toSorted((a, b) => a.id - b.id);
  return { count: attributes.length, attributes };
}
