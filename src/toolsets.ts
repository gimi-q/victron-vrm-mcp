/**
 * Toolsets group tools so a client only pays (in context tokens) for what it uses.
 *
 * - Default toolsets: core + composites.
 * - `VRM_TOOLSETS=all` enables every toolset that is not opt-in.
 * - Opt-in toolsets (widgets, location, admin-readonly) are only enabled when named explicitly,
 *   because they are large (widgets) or expose more personal data (location, admin-readonly).
 * - `VRM_TOOLS` is an exact allowlist of tool names and overrides `VRM_TOOLSETS`.
 * - Read-only mode (the default) fails closed: a tool whose annotations do not say
 *   `readOnlyHint: true` is never exposed. Only VRM_WRITE=1 with VRM_WRITE_SITES turns it off and
 *   adds the `write` toolset (ADR-012); naming `write` alone lists nothing.
 */

export const TOOLSET_NAMES = [
  "core",
  "composites",
  "stats",
  "alarms",
  "diagnostics",
  "dess",
  "reports",
  "fleet",
  "widgets",
  "location",
  "admin-readonly",
  "write"
] as const;

export type ToolsetName = (typeof TOOLSET_NAMES)[number];

export interface ToolsetInfo {
  readonly description: string;
  /** Enabled when VRM_TOOLSETS is not set. */
  readonly default: boolean;
  /** Never enabled by `all`; must be named explicitly. */
  readonly optIn: boolean;
}

export const TOOLSETS: Readonly<Record<ToolsetName, ToolsetInfo>> = {
  core: { description: "Account, installation list and site overview.", default: true, optIn: false },
  composites: { description: "Answer-shaped tools that combine several VRM calls.", default: true, optIn: false },
  stats: { description: "Time series and energy totals.", default: false, optIn: false },
  alarms: { description: "Alarm rules and the alarm/fault history.", default: false, optIn: false },
  diagnostics: { description: "Device diagnostics, data attributes and firmware.", default: false, optIn: false },
  dess: { description: "Dynamic ESS schedules, settings and forecasts.", default: false, optIn: false },
  reports: { description: "VRM Reports API downloads and reports.", default: false, optIn: false },
  fleet: { description: "Multi-site and fleet-level views.", default: false, optIn: false },
  widgets: { description: "Raw VRM dashboard widgets (large, opt-in).", default: false, optIn: true },
  location: { description: "GPS tracks and site location (personal data, opt-in).", default: false, optIn: true },
  "admin-readonly": {
    description: "Site users, invites and access tokens (personal data, opt-in).",
    default: false,
    optIn: true
  },
  write: {
    description: "Changes to alarms, tags, settings and Dynamic ESS, each approved by a human (VRM_WRITE only).",
    default: false,
    optIn: true
  }
};

export const DEFAULT_TOOLSETS: readonly ToolsetName[] = TOOLSET_NAMES.filter((name) => TOOLSETS[name].default);

/** Keyword accepted in VRM_TOOLSETS that expands to every non-opt-in toolset. */
export const ALL_KEYWORD = "all";

export function isToolsetName(value: string): value is ToolsetName {
  return (TOOLSET_NAMES as readonly string[]).includes(value);
}

/**
 * Expands a validated VRM_TOOLSETS list into toolset names, in canonical order.
 * Unknown names are the caller's job (config validation rejects them).
 */
export function resolveToolsets(requested: readonly string[]): ToolsetName[] {
  const wanted = new Set(requested);
  return TOOLSET_NAMES.filter((name) => wanted.has(name) || (wanted.has(ALL_KEYWORD) && !TOOLSETS[name].optIn));
}

/** The minimum a selector needs to know about a tool. */
export interface SelectableTool {
  readonly name: string;
  readonly toolset: ToolsetName;
  readonly annotations: { readonly readOnlyHint?: boolean | undefined };
}

export interface Selection {
  readonly toolsets: readonly ToolsetName[];
  /** Exact allowlist (VRM_TOOLS). When set, toolsets are ignored. */
  readonly tools: readonly string[] | undefined;
  readonly readOnly: boolean;
}

export class UnknownToolError extends Error {
  override readonly name = "UnknownToolError";
}

/** Canonical order: toolset order first, then tool name. Deterministic for prompt caching. */
export function compareTools(a: SelectableTool, b: SelectableTool): number {
  const byToolset = TOOLSET_NAMES.indexOf(a.toolset) - TOOLSET_NAMES.indexOf(b.toolset);
  if (byToolset !== 0) return byToolset;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/**
 * Picks the tools to expose. Throws UnknownToolError when VRM_TOOLS names a tool that does not
 * exist, so a typo fails at startup instead of silently hiding a tool.
 */
export function selectTools<T extends SelectableTool>(all: readonly T[], selection: Selection): T[] {
  const byName = new Set(all.map((tool) => tool.name));
  if (selection.tools !== undefined) {
    const unknown = selection.tools.filter((name) => !byName.has(name));
    if (unknown.length > 0) {
      throw new UnknownToolError(
        `Unknown tool in VRM_TOOLS: ${unknown.join(", ")}. Run "vrm-mcp tools --all" to list names.`
      );
    }
  }
  const allow = selection.tools === undefined ? undefined : new Set(selection.tools);
  const enabled = new Set(selection.toolsets);
  return all
    .filter((tool) => (allow === undefined ? enabled.has(tool.toolset) : allow.has(tool.name)))
    .filter((tool) => !selection.readOnly || tool.annotations.readOnlyHint === true)
    .toSorted(compareTools);
}
