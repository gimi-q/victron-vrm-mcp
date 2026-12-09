/**
 * What the resources, prompts and completions of one server need: the finalized tool host (for
 * the VRM client, the logger and the enabled tool set), the site allowlist and a clock.
 *
 * Runtime-agnostic: no Node imports (the hosted Worker builds servers through the same code).
 */
import type { ToolHost } from "../registry.js";

export interface ExtrasContext {
  /** Finalized host: `host.enabled` is set. */
  readonly host: ToolHost;
  /** VRM_ALLOWED_SITES, or undefined when every site the token can read is allowed. */
  readonly allowedSites: ReadonlySet<number> | undefined;
  readonly now: () => number;
}

export function createExtrasContext(host: ToolHost, allowedSites: readonly number[] | undefined): ExtrasContext {
  return {
    host,
    allowedSites: allowedSites === undefined ? undefined : new Set(allowedSites),
    now: host.deps.now ?? (() => Date.now())
  };
}

/** True when the tool is registered and enabled on this server. */
export function isEnabled(context: ExtrasContext, tool: string): boolean {
  return context.host.enabled?.has(tool) === true;
}
