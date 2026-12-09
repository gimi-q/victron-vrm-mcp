/**
 * Builds the smallest valid arguments for any tool from its listed inputSchema, so matrix tests
 * cover every registered tool without a hand-kept table. Only required properties are filled.
 *
 * Values are chosen to pass every constraint the listed schemas use today (minimum,
 * exclusiveMinimum, enum, minItems, pattern by property name). A tool whose input has a rule the
 * JSON Schema cannot express (for example "preset or start") gets an entry in OVERRIDES; the
 * matrix asserts that every call got past input validation, so a missing override fails loudly.
 */
import type { Tool } from "@modelcontextprotocol/client";

/** A real demo site and user id; the values only need to be positive integers. */
export const SITE_ID = 151_734;
export const USER_ID = 22;
/** 2026-12-01T00:00:00Z and one day later, in Unix seconds. */
export const START_S = 1_764_547_200;
export const END_S = START_S + 86_400;

interface PropertySchema {
  readonly type?: string;
  readonly enum?: readonly unknown[];
  readonly minimum?: number;
  readonly exclusiveMinimum?: number;
  readonly minItems?: number;
  readonly items?: PropertySchema;
  readonly pattern?: string;
}

/** Values for string properties whose pattern the generic rule cannot satisfy. */
const BY_NAME: Readonly<Record<string, unknown>> = {
  victronConnectVersion: "6.10",
  idSite: SITE_ID,
  siteId: SITE_ID,
  idUser: USER_ID,
  start: START_S,
  end: END_S
};

/** Per-tool extra arguments for cross-field rules that JSON Schema cannot show. */
export const OVERRIDES: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  // widget defaults to "Graph", which needs at least one attribute code.
  vrm_get_widget: { attributeCodes: ["SOC"] }
};

export function valueFor(name: string, schema: PropertySchema): unknown {
  if (Object.hasOwn(BY_NAME, name)) return BY_NAME[name];
  if (schema.enum !== undefined) return schema.enum[0];
  if (schema.type === "integer" || schema.type === "number") {
    return schema.minimum ?? (schema.exclusiveMinimum === undefined ? 1 : schema.exclusiveMinimum + 1);
  }
  if (schema.type === "boolean") return false;
  if (schema.type === "array") {
    const item = valueFor(name === "siteIds" ? "idSite" : `${name}[]`, schema.items ?? {});
    return Array.from({ length: Math.max(1, schema.minItems ?? 1) }, () => item);
  }
  return "x";
}

export function minimalArgs(tool: Tool): Record<string, unknown> {
  const properties = (tool.inputSchema.properties ?? {}) as Record<string, PropertySchema>;
  const required = tool.inputSchema.required ?? [];
  const args = Object.fromEntries(required.map((name) => [name, valueFor(name, properties[name] ?? {})]));
  return { ...args, ...OVERRIDES[tool.name] };
}
