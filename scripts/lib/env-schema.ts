/**
 * Reads the environment schema out of src/config.ts without executing it. `EnvSchema` is private
 * to that module (config is read in exactly one place), so the generator parses the source:
 * every property of `const EnvSchema = z.object({...})` is one variable, and the helper it is
 * built with (flag, intInRange, oneOf, optionalSecret) gives its type, range and default.
 * Arguments are evaluated from literals, file-level constants and the exported values passed in
 * `scope` (DEFAULTS, LIMITS, ...), so the documented defaults are the ones the code uses.
 */
import ts from "typescript";

export type EnvKind = "flag" | "integer" | "enum" | "secret" | "custom";

export interface EnvVar {
  readonly name: string;
  readonly kind: EnvKind;
  readonly defaultValue?: string | number | boolean;
  readonly min?: number;
  readonly max?: number;
  readonly values?: readonly string[];
}

export type Scope = Readonly<Record<string, unknown>>;

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isAsExpression(current) || ts.isParenthesizedExpression(current) || ts.isSatisfiesExpression(current)) {
    current = current.expression;
  }
  return current;
}

/** Top-level `const NAME = <expression>` declarations of a file. */
export function fileConstants(source: ts.SourceFile): Map<string, ts.Expression> {
  const constants = new Map<string, ts.Expression>();
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
        constants.set(declaration.name.text, unwrap(declaration.initializer));
      }
    }
  }
  return constants;
}

/** Evaluates the small expression language the schema helpers are called with. */
export function evaluate(node: ts.Expression, constants: ReadonlyMap<string, ts.Expression>, scope: Scope): unknown {
  const expression = unwrap(node);
  if (ts.isNumericLiteral(expression)) return Number(expression.text);
  if (ts.isStringLiteralLike(expression)) return expression.text;
  if (expression.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (expression.kind === ts.SyntaxKind.FalseKeyword) return false;
  if (ts.isPrefixUnaryExpression(expression) && expression.operator === ts.SyntaxKind.MinusToken) {
    return -(evaluate(expression.operand, constants, scope) as number);
  }
  if (ts.isArrayLiteralExpression(expression)) {
    return expression.elements.map((element) => evaluate(element, constants, scope));
  }
  if (ts.isIdentifier(expression)) {
    if (Object.hasOwn(scope, expression.text)) return scope[expression.text];
    const constant = constants.get(expression.text);
    if (constant !== undefined) return evaluate(constant, constants, scope);
  }
  if (ts.isPropertyAccessExpression(expression)) {
    const target = evaluate(expression.expression, constants, scope);
    if (typeof target === "object" && target !== null && Object.hasOwn(target, expression.name.text)) {
      return (target as Record<string, unknown>)[expression.name.text];
    }
  }
  throw new Error(`Cannot evaluate \`${expression.getText()}\` in the environment schema`);
}

function findSchema(source: ts.SourceFile, constants: ReadonlyMap<string, ts.Expression>): ts.ObjectLiteralExpression {
  const initializer = constants.get("EnvSchema");
  const argument = initializer !== undefined && ts.isCallExpression(initializer) ? initializer.arguments[0] : undefined;
  if (argument === undefined || !ts.isObjectLiteralExpression(argument)) {
    throw new Error(`${source.fileName}: expected \`const EnvSchema = z.object({ ... })\``);
  }
  return argument;
}

const HELPERS: Readonly<Record<string, { kind: Exclude<EnvKind, "custom">; arity: number }>> = {
  flag: { kind: "flag", arity: 2 },
  intInRange: { kind: "integer", arity: 4 },
  oneOf: { kind: "enum", arity: 3 },
  optionalSecret: { kind: "secret", arity: 1 }
};

function describeProperty(
  name: string,
  value: ts.Expression,
  constants: ReadonlyMap<string, ts.Expression>,
  scope: Scope
): EnvVar {
  const call = unwrap(value);
  const helper =
    ts.isCallExpression(call) && ts.isIdentifier(call.expression) ? HELPERS[call.expression.text] : undefined;
  if (helper === undefined || !ts.isCallExpression(call)) return { name, kind: "custom" };
  const args = call.arguments.map((argument) => evaluate(argument, constants, scope));
  if (args.length !== helper.arity || args[0] !== name) {
    throw new Error(`${name}: expected ${call.expression.getText()}("${name}", ...) with ${helper.arity} argument(s)`);
  }
  switch (helper.kind) {
    case "flag":
      return { name, kind: "flag", defaultValue: args[1] as boolean };
    case "integer":
      return { name, kind: "integer", min: args[1] as number, max: args[2] as number, defaultValue: args[3] as number };
    case "enum":
      return { name, kind: "enum", values: args[1] as string[], defaultValue: args[2] as string };
    case "secret":
      return { name, kind: "secret" };
  }
}

/** Every variable of EnvSchema, in declaration order. */
export function extractEnvSchema(sourceText: string, fileName: string, scope: Scope): EnvVar[] {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const constants = fileConstants(source);
  return findSchema(source, constants).properties.map((property) => {
    if (!ts.isPropertyAssignment(property) || !ts.isIdentifier(property.name)) {
      throw new Error(`${fileName}: EnvSchema properties must be plain \`NAME: helper(...)\` assignments`);
    }
    return describeProperty(property.name.text, property.initializer, constants, scope);
  });
}

/** Evaluates a file-level constant by name (for example TRUE_WORDS). */
export function readConstant(sourceText: string, fileName: string, name: string, scope: Scope): unknown {
  const source = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true);
  const constants = fileConstants(source);
  const node = constants.get(name);
  if (node === undefined) throw new Error(`${fileName} has no top-level constant ${name}`);
  return evaluate(node, constants, scope);
}
