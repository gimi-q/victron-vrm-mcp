import ts from "typescript";
import { describe, expect, it } from "vitest";
import { evaluate, extractEnvSchema, fileConstants, readConstant } from "../../scripts/lib/env-schema.js";

function expression(text: string, prelude = ""): { node: ts.Expression; constants: Map<string, ts.Expression> } {
  const source = ts.createSourceFile("x.ts", `${prelude}\nconst __probe = ${text};`, ts.ScriptTarget.Latest, true);
  const constants = fileConstants(source);
  return { node: constants.get("__probe") as ts.Expression, constants };
}

const run = (text: string, scope: Record<string, unknown> = {}, prelude = "") => {
  const { node, constants } = expression(text, prelude);
  return evaluate(node, constants, scope);
};

describe("evaluate", () => {
  it("evaluates literals, including numeric separators and negative numbers", () => {
    expect(run("30_000")).toBe(30000);
    expect(run("-5")).toBe(-5);
    expect(run('"text"')).toBe("text");
    expect(run("`plain`")).toBe("plain");
    expect(run("true")).toBe(true);
    expect(run("false")).toBe(false);
    expect(run('["a", 1, false]')).toEqual(["a", 1, false]);
  });

  it("unwraps as const, satisfies and parentheses", () => {
    expect(run('(["x"] as const) satisfies readonly string[]')).toEqual(["x"]);
  });

  it("resolves identifiers from the scope first, then from file constants", () => {
    expect(run("A", { A: 1 }, "const A = 2;")).toBe(1);
    expect(run("A", {}, "const A = 2;")).toBe(2);
    expect(run("B", {}, 'const A = ["x"] as const; const B = A;')).toEqual(["x"]);
  });

  it("reads own properties of evaluated objects", () => {
    expect(run("LIMITS.timeoutMs.min", { LIMITS: { timeoutMs: { min: 1000 } } })).toBe(1000);
  });

  it("refuses everything else with the expression in the message", () => {
    expect(() => run("UNKNOWN")).toThrow("Cannot evaluate `UNKNOWN` in the environment schema");
    expect(() => run("O.missing", { O: {} })).toThrow("Cannot evaluate `O.missing`");
    expect(() => run("O.toString", { O: {} })).toThrow("Cannot evaluate `O.toString`");
    expect(() => run("N.x", { N: null })).toThrow("Cannot evaluate `N.x`");
    expect(() => run("S.length", { S: "abc" })).toThrow("Cannot evaluate `S.length`");
    expect(() => run("1 + 1")).toThrow("Cannot evaluate `1 + 1`");
    expect(() => run("!true")).toThrow("Cannot evaluate `!true`");
    expect(() => run("f()")).toThrow("Cannot evaluate `f()`");
  });
});

describe("fileConstants", () => {
  it("collects only top-level const-like declarations with initialisers and identifier names", () => {
    const source = ts.createSourceFile(
      "x.ts",
      "const A = 1 as const;\nlet B;\nconst { C } = { C: 1 };\nfunction f() { const D = 1; return D; }\nexport const E = 2, F = 3;",
      ts.ScriptTarget.Latest,
      true
    );
    expect([...fileConstants(source).keys()]).toEqual(["A", "E", "F"]);
    expect(fileConstants(source).get("A")?.getText()).toBe("1");
  });
});

const SCHEMA = (body: string, prelude = "") =>
  ["const TRUE_WORDS = ['1', 'on'];", prelude, "const EnvSchema = z.object({", body, "});"].join("\n");

describe("extractEnvSchema", () => {
  const scope = { DEFAULTS: { port: 3000 }, MODES: ["a", "b"] };

  it("derives kind, range, values and default from each helper", () => {
    const text = SCHEMA(
      [
        '  F: flag("F", true),',
        '  I: intInRange("I", 1, 65_535, DEFAULTS.port),',
        '  E: oneOf("E", MODES, "b"),',
        '  S: optionalSecret("S"),',
        "  C: customList,",
        "  P: z.preprocess(trim, z.string().optional()),",
        '  W: (flag("W", false) as never)'
      ].join("\n")
    );
    expect(extractEnvSchema(text, "config.ts", scope)).toEqual([
      { name: "F", kind: "flag", defaultValue: true },
      { name: "I", kind: "integer", min: 1, max: 65535, defaultValue: 3000 },
      { name: "E", kind: "enum", values: ["a", "b"], defaultValue: "b" },
      { name: "S", kind: "secret" },
      { name: "C", kind: "custom" },
      { name: "P", kind: "custom" },
      { name: "W", kind: "flag", defaultValue: false }
    ]);
  });

  it("rejects a helper called with another variable's name or the wrong number of arguments", () => {
    expect(() => extractEnvSchema(SCHEMA('  A: flag("B", true),'), "c.ts", scope)).toThrow(
      'A: expected flag("A", ...) with 2 argument(s)'
    );
    expect(() => extractEnvSchema(SCHEMA('  A: oneOf("A", MODES),'), "c.ts", scope)).toThrow(
      'A: expected oneOf("A", ...) with 3 argument(s)'
    );
  });

  it("rejects properties that are not plain assignments", () => {
    expect(() => extractEnvSchema(SCHEMA("  ...base,"), "c.ts", scope)).toThrow(
      "c.ts: EnvSchema properties must be plain `NAME: helper(...)` assignments"
    );
    expect(() => extractEnvSchema(SCHEMA('  ["A"]: flag("A", true),'), "c.ts", scope)).toThrow("must be plain");
  });

  it("requires const EnvSchema = <call>({ ... })", () => {
    const expected = "c.ts: expected `const EnvSchema = z.object({ ... })`";
    expect(() => extractEnvSchema("const Other = z.object({});", "c.ts", scope)).toThrow(expected);
    expect(() => extractEnvSchema("const EnvSchema = {};", "c.ts", scope)).toThrow(expected);
    expect(() => extractEnvSchema("const EnvSchema = z.object();", "c.ts", scope)).toThrow(expected);
    expect(() => extractEnvSchema("const EnvSchema = z.object(shape);", "c.ts", scope)).toThrow(expected);
  });
});

describe("readConstant", () => {
  it("evaluates a top-level constant by name", () => {
    expect(readConstant(SCHEMA(""), "c.ts", "TRUE_WORDS", {})).toEqual(["1", "on"]);
  });

  it("quotes the expression it cannot evaluate", () => {
    expect(() => readConstant("const A = f(1);", "c.ts", "A", {})).toThrow("Cannot evaluate `f(1)`");
  });

  it("names a missing constant", () => {
    expect(() => readConstant("const A = 1;", "c.ts", "B", {})).toThrow("c.ts has no top-level constant B");
  });
});
