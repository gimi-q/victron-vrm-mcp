import { describe, expect, it } from "vitest";
import * as z from "zod";
import {
  hasNumericType,
  hasTypeArrays,
  openObjects,
  portableJsonSchema,
  usesDialectSpecificKeywords
} from "./json-schema.js";

const zodJson = (schema: z.ZodType, io: "input" | "output" = "output") =>
  z.toJSONSchema(schema, { target: "draft-2020-12", io }) as Record<string, unknown>;

describe("portableJsonSchema", () => {
  it("rewrites zod 4 nullable type arrays to anyOf and keeps annotations outside", () => {
    const schema = zodJson(z.object({ email: z.string().min(1).nullable().describe("mail") }));
    expect(hasTypeArrays(schema) || JSON.stringify(schema).includes('"anyOf"')).toBe(true);
    const out = portableJsonSchema(schema);
    expect(hasTypeArrays(out)).toBe(false);
    expect((out.properties as Record<string, unknown>).email).toEqual({
      description: "mail",
      anyOf: [{ type: "string", minLength: 1 }, { type: "null" }]
    });
  });

  it("rewrites type arrays written by hand, including enums with null and single types", () => {
    expect(portableJsonSchema({ type: ["string", "null"], enum: ["a", null], title: "t" })).toEqual({
      title: "t",
      anyOf: [{ type: "string", enum: ["a"] }, { type: "null" }]
    });
    expect(portableJsonSchema({ type: ["integer"], minimum: 1 })).toEqual({ type: "integer", minimum: 1 });
    expect(portableJsonSchema({ type: ["string", "number"] })).toEqual({
      anyOf: [{ type: "string" }, { type: "number" }]
    });
    expect(portableJsonSchema({ type: ["string", 5] })).toEqual({ type: "string" });
  });

  it("recurses into every kind of subschema", () => {
    const nullable = { type: ["string", "null"] };
    const fixed = { anyOf: [{ type: "string" }, { type: "null" }] };
    const out = portableJsonSchema({
      type: "object",
      properties: { a: nullable, b: true },
      patternProperties: { "^x": nullable },
      additionalProperties: nullable,
      items: nullable,
      anyOf: [nullable, false],
      oneOf: [nullable],
      allOf: [nullable],
      not: nullable,
      if: nullable,
      then: nullable,
      else: nullable,
      contains: nullable,
      definitions: { d: nullable }
    });
    expect(out).toEqual({
      type: "object",
      properties: { a: fixed, b: true },
      patternProperties: { "^x": fixed },
      additionalProperties: fixed,
      items: fixed,
      anyOf: [fixed, false],
      oneOf: [fixed],
      allOf: [fixed],
      not: fixed,
      if: fixed,
      then: fixed,
      else: fixed,
      contains: fixed,
      definitions: { d: fixed }
    });
    expect(portableJsonSchema({ properties: "weird" })).toEqual({ properties: "weird" });
  });

  it("drops the meaningless safe-integer bounds of z.int() and keeps real bounds", () => {
    const out = portableJsonSchema(zodJson(z.object({ id: z.int().positive(), n: z.int(), m: z.int().max(10) })));
    const props = out.properties as Record<string, Record<string, unknown>>;
    expect(props.id).toEqual({ type: "integer", exclusiveMinimum: 0 });
    expect(props.n).toEqual({ type: "integer" });
    expect(props.m).toEqual({ type: "integer", maximum: 10 });
  });

  it("strips $schema only when no 2020-12-specific keyword is used", () => {
    const plain = zodJson(z.object({ a: z.string() }));
    expect(plain.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(portableJsonSchema(plain).$schema).toBeUndefined();

    const tuple = zodJson(z.object({ t: z.tuple([z.string(), z.number()]) }));
    expect(usesDialectSpecificKeywords(tuple)).toBe(true);
    expect(portableJsonSchema(tuple).$schema).toBe("https://json-schema.org/draft/2020-12/schema");
  });

  it("spells 'anything' as true / no items instead of {} (same meaning)", () => {
    expect(portableJsonSchema({ type: "object", additionalProperties: {} })).toEqual({
      type: "object",
      additionalProperties: true
    });
    expect(portableJsonSchema({ type: "array", items: {} })).toEqual({ type: "array" });
    expect(portableJsonSchema({ type: "object", additionalProperties: false, items: { type: "string" } })).toEqual({
      type: "object",
      additionalProperties: false,
      items: { type: "string" }
    });
  });

  it("does not mutate its input", () => {
    const input = { $schema: "x", type: ["string", "null"] };
    portableJsonSchema(input);
    expect(input).toEqual({ $schema: "x", type: ["string", "null"] });
  });
});

describe("schema predicates", () => {
  it("detects dialect-specific keywords at any depth", () => {
    expect(usesDialectSpecificKeywords({ properties: { a: { $defs: {} } } })).toBe(true);
    expect(usesDialectSpecificKeywords([{ unevaluatedItems: false }])).toBe(true);
    expect(usesDialectSpecificKeywords({ type: "object" })).toBe(false);
    expect(usesDialectSpecificKeywords("prefixItems")).toBe(false);
  });

  it("detects type arrays at any depth", () => {
    expect(hasTypeArrays({ properties: { a: { type: ["string", "null"] } } })).toBe(true);
    expect(hasTypeArrays([{ type: "string" }])).toBe(false);
    expect(hasTypeArrays(null)).toBe(false);
  });

  it("detects numeric types at any depth", () => {
    expect(hasNumericType({ properties: { a: { type: "integer" } } })).toBe(true);
    expect(hasNumericType({ items: [{ type: ["number", "null"] }] })).toBe(true);
    expect(hasNumericType({ type: "string" })).toBe(false);
    expect(hasNumericType(7)).toBe(false);
  });
});

describe("openObjects", () => {
  it("removes every additionalProperties: false, at any depth and inside arrays, and keeps the rest", () => {
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["a"],
      properties: {
        a: {
          type: "array",
          items: { type: "object", additionalProperties: false, properties: { b: { type: "string" } } }
        },
        map: { type: "object", additionalProperties: { type: "number" } },
        either: { anyOf: [{ type: "object", additionalProperties: false }, { type: "null" }] }
      }
    };
    expect(openObjects(schema)).toEqual({
      type: "object",
      required: ["a"],
      properties: {
        a: { type: "array", items: { type: "object", properties: { b: { type: "string" } } } },
        map: { type: "object", additionalProperties: { type: "number" } },
        either: { anyOf: [{ type: "object" }, { type: "null" }] }
      }
    });
    // A pure function: the input is left as it was.
    expect(schema.additionalProperties).toBe(false);
  });
});
