/**
 * Contract helper: validates structuredContent against the outputSchema the server listed, with
 * an independent JSON Schema 2020-12 validator (Ajv), not the SDK's own.
 */
import { Ajv2020 } from "ajv/dist/2020.js";
import { expect } from "vitest";
import type { Tool } from "@modelcontextprotocol/client";

const ajv = new Ajv2020({ strict: false, allErrors: true });

export function assertMatchesOutputSchema(tool: Tool, structured: unknown): void {
  expect(tool.outputSchema, `${tool.name} lists an outputSchema`).toBeDefined();
  const validate = ajv.compile(tool.outputSchema as object);
  const ok = validate(structured);
  expect(ok, `${tool.name}: ${ajv.errorsText(validate.errors)}`).toBe(true);
}

/**
 * The check MCP Inspector 2.18 runs on every tools/call result (core/mcp/toolOutputValidation.ts in
 * @modelcontextprotocol/inspector 2.18.0): with an outputSchema, structuredContent must validate
 * against it, even on an isError result; only an isError result may leave it out. Returns the
 * violation, or undefined when the result passes.
 */
export function inspectorOutputViolation(
  tool: Tool,
  result: { readonly structuredContent?: unknown; readonly isError?: unknown }
): string | undefined {
  if (tool.outputSchema === undefined) return undefined;
  if (result.structuredContent === undefined || result.structuredContent === null) {
    return result.isError === true
      ? undefined
      : `Tool "${tool.name}" declares an output schema but returned no structured content`;
  }
  const validate = ajv.compile(tool.outputSchema as object);
  return validate(result.structuredContent) ? undefined : ajv.errorsText(validate.errors);
}
