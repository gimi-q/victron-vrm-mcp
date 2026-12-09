/**
 * Post-processing of the JSON Schemas that zod 4 emits for tools/list.
 *
 * 1. Nullable fields: zod 4.6 emits `"type": ["string", "null"]`. MCP Inspector --strict flags
 *    type arrays as a portability problem (some clients only read a single `type`), so they are
 *    rewritten to `anyOf: [{ type: "string", ...constraints }, { type: "null" }]`.
 * 2. `$schema`: the SDK and zod add the 2020-12 dialect URI to every schema (about 60 chars per
 *    schema). MCP 2025-11-25 made 2020-12 the default dialect when `$schema` is absent
 *    (SEP-1613), and the schemas here use no keyword whose meaning differs between draft-07 and
 *    2020-12. So dropping it is safe. That is checked, not assumed: if a schema contains a
 *    2020-12-only keyword, `$schema` is kept.
 * 3. `z.int()` adds +/-9007199254740991 bounds. They carry no information, so they are dropped.
 * 4. Empty subschemas (`{}`, "anything") under `additionalProperties` become `true` and under
 *    `items` are removed. Both spellings mean the same; Inspector --strict flags the `{}` form.
 *
 * Runtime-agnostic and pure.
 */

export type JsonSchema = Record<string, unknown>;

/** Keywords that only exist (or changed meaning) in 2020-12; their presence keeps `$schema`. */
export const DIALECT_SPECIFIC_KEYWORDS = [
  "prefixItems",
  "$defs",
  "$dynamicRef",
  "$dynamicAnchor",
  "dependentSchemas",
  "dependentRequired",
  "unevaluatedProperties",
  "unevaluatedItems",
  "$anchor"
] as const;

/** Keywords that describe the value as a whole and stay on the outer schema of a nullable. */
const ANNOTATIONS = new Set(["description", "title", "default", "examples", "deprecated", "readOnly", "writeOnly"]);

const SUBSCHEMA_MAPS = ["properties", "patternProperties", "$defs", "definitions"] as const;
const SUBSCHEMA_LISTS = ["anyOf", "oneOf", "allOf", "prefixItems"] as const;
const SUBSCHEMA_SINGLE = ["items", "additionalProperties", "not", "if", "then", "else", "contains"] as const;

const isObject = (value: unknown): value is JsonSchema =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function mapValues(value: unknown, fn: (schema: JsonSchema) => JsonSchema): unknown {
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).map(([key, sub]) => [key, isObject(sub) ? fn(sub) : sub]));
}

/** Applies `fn` to every direct subschema of `schema`. */
function mapSubschemas(schema: JsonSchema, fn: (schema: JsonSchema) => JsonSchema): JsonSchema {
  const out: JsonSchema = { ...schema };
  for (const key of SUBSCHEMA_MAPS) if (key in out) out[key] = mapValues(out[key], fn);
  for (const key of SUBSCHEMA_LISTS) {
    const list = out[key];
    if (Array.isArray(list)) out[key] = list.map((item: unknown) => (isObject(item) ? fn(item) : item));
  }
  for (const key of SUBSCHEMA_SINGLE) {
    const sub = out[key];
    if (isObject(sub)) out[key] = fn(sub);
  }
  return out;
}

const SAFE_MAX = Number.MAX_SAFE_INTEGER;

function dropSafeIntegerBounds(schema: JsonSchema): JsonSchema {
  const out = { ...schema };
  if (out.minimum === -SAFE_MAX) delete out.minimum;
  if (out.maximum === SAFE_MAX) delete out.maximum;
  return out;
}

/** Rewrites `type: [T, "null"]` (and `[T]`) into a single type or an anyOf with null. */
function rewriteTypeArray(schema: JsonSchema): JsonSchema {
  const type = schema.type;
  if (!Array.isArray(type)) return schema;
  const types = type.filter((t): t is string => typeof t === "string");
  const nonNull = types.filter((t) => t !== "null");
  const outer: JsonSchema = {};
  const inner: JsonSchema = {};
  for (const [key, value] of Object.entries(schema)) {
    if (key === "type") continue;
    if (ANNOTATIONS.has(key)) outer[key] = value;
    else inner[key] = value;
  }
  if (Array.isArray(inner.enum)) inner.enum = inner.enum.filter((item: unknown) => item !== null);
  const branches: JsonSchema[] = nonNull.map((t) => ({ type: t, ...inner }));
  if (types.includes("null")) branches.push({ type: "null" });
  if (branches.length === 1) return { ...outer, ...branches[0] };
  return { ...outer, anyOf: branches };
}

const isEmptySchema = (value: unknown): boolean => isObject(value) && Object.keys(value).length === 0;

function normaliseEmptySubschemas(schema: JsonSchema): JsonSchema {
  const out = { ...schema };
  if (isEmptySchema(out.additionalProperties)) out.additionalProperties = true;
  if (isEmptySchema(out.items)) delete out.items;
  return out;
}

function rewrite(schema: JsonSchema): JsonSchema {
  return rewriteTypeArray(dropSafeIntegerBounds(normaliseEmptySubschemas(mapSubschemas(schema, rewrite))));
}

/** True when the schema (at any depth) uses a keyword that is specific to 2020-12. */
export function usesDialectSpecificKeywords(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(usesDialectSpecificKeywords);
  if (!isObject(value)) return false;
  return Object.entries(value).some(
    ([key, sub]) => (DIALECT_SPECIFIC_KEYWORDS as readonly string[]).includes(key) || usesDialectSpecificKeywords(sub)
  );
}

/** Returns the portable form of a zod-emitted JSON Schema (see module comment). */
export function portableJsonSchema(schema: JsonSchema): JsonSchema {
  const out = rewrite(schema);
  if (!usesDialectSpecificKeywords(out)) delete out.$schema;
  return out;
}

/**
 * Removes every `additionalProperties: false`. Used for listed output schemas only: the server
 * produces that data, so "no other keys" tells a client nothing it can act on, and the keyword
 * cost about 1,100 tokens of tools/list across all toolsets. Inputs stay closed (strict).
 * `additionalProperties` with a schema (maps) is kept.
 */
export function openObjects(value: JsonSchema): JsonSchema {
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(visit);
    if (!isObject(node)) return node;
    return Object.fromEntries(
      Object.entries(node)
        .filter(([key, sub]) => !(key === "additionalProperties" && sub === false))
        .map(([key, sub]) => [key, visit(sub)])
    );
  };
  return visit(value) as JsonSchema;
}

/** True when any `type` keyword anywhere is an array (what Inspector --strict warns about). */
export function hasTypeArrays(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasTypeArrays);
  if (!isObject(value)) return false;
  return Array.isArray(value.type) || Object.values(value).some(hasTypeArrays);
}

/** True when the schema (at any depth) mentions a numeric type. */
export function hasNumericType(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasNumericType);
  if (!isObject(value)) return false;
  const type = value.type;
  const types = Array.isArray(type) ? type : [type];
  return types.includes("number") || types.includes("integer") || Object.values(value).some(hasNumericType);
}
