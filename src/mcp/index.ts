/**
 * Resources, prompts and completions, registered after the tools are finalized (prompts depend on
 * which tools are enabled).
 *
 * Capabilities: the SDK advertises `listChanged: true` for resources and prompts by default. These
 * lists never change while a server runs, so they are declared `listChanged: false` first, and
 * resources/subscribe is not offered. The prompts capability is only declared when at least one
 * prompt is registered. `completions` is added by the SDK because the resource template and the
 * prompts carry completable arguments.
 *
 * Runtime-agnostic: no Node imports.
 */
import { createExtrasContext } from "./context.js";
import { registerPrompts } from "./prompts.js";
import { registerResources } from "./resources.js";
import type { ToolHost } from "../registry.js";
import type { CacheHint, McpServer } from "@modelcontextprotocol/server";

const HOUR_MS = 3_600_000;

/** 2026-07-28 cache hints for the list results this module adds; static for a server's life. */
export const LIST_CACHE_HINTS: Readonly<
  Record<"prompts/list" | "resources/list" | "resources/templates/list", CacheHint>
> = {
  "prompts/list": { ttlMs: HOUR_MS, cacheScope: "public" },
  "resources/list": { ttlMs: HOUR_MS, cacheScope: "public" },
  "resources/templates/list": { ttlMs: HOUR_MS, cacheScope: "public" }
};

export interface ExtrasSummary {
  readonly prompts: readonly string[];
}

/** Registers resources, prompts and completions on a server whose tools are finalized. */
export function registerMcpExtras(
  server: McpServer,
  host: ToolHost,
  allowedSites: readonly number[] | undefined
): ExtrasSummary {
  const context = createExtrasContext(host, allowedSites);
  registerResources(server, context);
  return { prompts: registerPrompts(server, context) };
}
