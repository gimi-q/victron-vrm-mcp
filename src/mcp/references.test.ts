import { describe, expect, it } from "vitest";
import { registrationHost } from "../../test/support/host.js";
import { MAX_SPAN_BY_INTERVAL, PERIODS } from "../dto/stats.js";
import { PRESETS } from "../time.js";
import { registerAllDomains } from "../tools/index.js";
import { TOOLSETS, TOOLSET_NAMES } from "../toolsets.js";
import { OVERALL_STATS_TYPES, STATS_INTERVALS, STATS_TYPES } from "../vrm/endpoints/stats.js";
import { createExtrasContext } from "./context.js";
import {
  AttributeCatalogue,
  PRESET_MEANINGS,
  STATS_TYPE_NOTES,
  StatsReference,
  ToolsetMap,
  statsReference,
  toAttributeCatalogue,
  toolsetMap
} from "./references.js";

describe("statsReference", () => {
  it("is generated from the enums and limits the tools enforce", () => {
    const reference = statsReference();
    expect(StatsReference.parse(reference)).toEqual(reference);
    expect(reference.stats.types.map((entry) => entry.type)).toEqual([...STATS_TYPES]);
    expect(reference.stats.intervals).toEqual([
      { interval: "15mins", maxRangeDays: 31 },
      { interval: "hours", maxRangeDays: 31 },
      { interval: "2hours", maxRangeDays: 31 },
      { interval: "days", maxRangeDays: 180 },
      { interval: "weeks", maxRangeDays: 140 },
      { interval: "months", maxRangeDays: 731 },
      { interval: "years", maxRangeDays: 1827 }
    ]);
    expect(reference.stats.intervals.map((entry) => entry.interval)).toEqual([...STATS_INTERVALS]);
    expect(Object.keys(MAX_SPAN_BY_INTERVAL)).toEqual([...STATS_INTERVALS]);
    expect(reference.stats.presets.map((entry) => entry.preset)).toEqual([...PRESETS]);
    expect(reference.overallStats).toEqual({
      tool: "vrm_get_overall_stats",
      types: [...OVERALL_STATS_TYPES],
      periods: [...PERIODS]
    });
    expect(reference.stats.tool).toBe("vrm_get_stats");
  });

  it("notes only the types with a checked fact, and explains every preset", () => {
    const reference = statsReference();
    expect(reference.stats.times).toBe("start and end are Unix seconds; presets are resolved in the site's time zone.");
    expect(reference.units).toBe(
      "Values are in each attribute code's VRM unit (W, V, A, %, kWh). Look codes up in vrm://reference/attribute-codes."
    );
    expect(reference.stats.types.filter((entry) => entry.note !== null).map((entry) => entry.type)).toEqual(
      Object.keys(STATS_TYPE_NOTES)
    );
    expect(reference.stats.types.find((entry) => entry.type === "venus")?.note).toBeNull();
    expect(reference.stats.presets.find((entry) => entry.preset === "last7d")?.covers).toBe(PRESET_MEANINGS.last7d);
    expect(JSON.stringify(reference)).toMatchSnapshot();
  });
});

describe("toolsetMap", () => {
  it("lists every toolset in order with its tools and what is enabled", () => {
    const host = registrationHost();
    registerAllDomains(host);
    host.enabled = new Set(["vrm_get_user_me", "vrm_get_stats"]);
    const map = toolsetMap(createExtrasContext(host, undefined));
    expect(ToolsetMap.parse(map)).toEqual(map);
    expect(map.toolsets.map((toolset) => toolset.name)).toEqual([...TOOLSET_NAMES]);
    expect([map.enabledTools, map.totalTools]).toEqual([2, host.queued.length]);
    const core = map.toolsets[0]!;
    expect(core).toMatchObject({ name: "core", ...TOOLSETS.core });
    expect(core.tools.map((tool) => tool.name)).toEqual(core.tools.map((tool) => tool.name).toSorted());
    expect(core.tools.find((tool) => tool.name === "vrm_get_user_me")).toEqual({
      name: "vrm_get_user_me",
      title: "Get my VRM account",
      enabled: true
    });
    expect(map.toolsets.flatMap((toolset) => toolset.tools).filter((tool) => tool.enabled)).toHaveLength(2);
    expect(map.toolsets.flatMap((toolset) => toolset.tools)).toHaveLength(host.queued.length);
    expect(map.howToEnable).toContain("VRM_TOOLSETS");
  });
});

describe("toAttributeCatalogue", () => {
  it("sorts by id, derives the unit and keeps nulls", () => {
    const catalogue = toAttributeCatalogue([
      { idDataAttribute: 51, code: "bs", description: "State of charge", formatWithUnit: "%.1F %%", dataType: "float" },
      { idDataAttribute: 2, code: undefined, description: null, formatWithUnit: null, dataType: undefined }
    ]);
    expect(AttributeCatalogue.parse(catalogue)).toEqual(catalogue);
    expect(catalogue).toEqual({
      count: 2,
      attributes: [
        { id: 2, code: null, description: null, unit: null, dataType: null },
        { id: 51, code: "bs", description: "State of charge", unit: "%", dataType: "float" }
      ]
    });
  });
});
