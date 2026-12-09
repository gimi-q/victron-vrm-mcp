/**
 * Reads a tool result the way the tests compare it: structuredContent for a success, and for an
 * isError result (which has no structuredContent, see errorResult in src/registry.ts) the
 * `{ error }` object from its JSON text block.
 */
import { toolErrorOf } from "../../src/registry.js";
import type { CallToolResult } from "@modelcontextprotocol/server";

interface AnyResult {
  readonly structuredContent?: unknown;
  readonly isError?: unknown;
  readonly content?: unknown;
}

export function structuredOf(result: AnyResult): any {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const error = toolErrorOf(result as CallToolResult);
  return error === undefined ? undefined : { error };
}
