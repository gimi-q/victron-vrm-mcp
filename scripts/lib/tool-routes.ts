/**
 * Static analysis: which VRM operations can each tool reach?
 *
 * Starting from a tool's handler, the analyser walks the code the handler can call (functions,
 * methods and arrow functions declared under src/, resolved through the TypeScript checker,
 * across imports) and collects:
 * - route ids from src/vrm/routes.ts used as string literals ("users.me"), and
 * - literal API paths ("/firmwares", `/installations/${id}/stats`), which is how the pre-1.0
 *   legacy client names its endpoints.
 *
 * Tool entries:
 * - new tools: an object literal with `name: "vrm_..."` and a `handler` property (defineTool)
 * - write tools: an object literal with `name: "vrm_..."` and a `plan` property (WriteToolDef,
 *   src/write/gate.ts); the whole literal is walked, since its read, plan and verify are separate
 *   functions and the gate that sends the planned request is opaque like the request core
 * - legacy tools: a property `vrm_...: (client, args) => ...` (the legacy handler table), used
 *   only for names that have no new-style definition
 *
 * What is deliberately not followed: type positions, parameters, classes as a whole, and
 * constants that hold arrays or objects (for example the legacy path allowlist, which mentions
 * every path). A route id hidden in a lookup table is therefore not seen; such a tool shows up
 * under "Tools with no detected VRM operation" in the report instead of being silently counted.
 * The request core (src/vrm/*.ts), the registry and the legacy adapter are opaque: they serve
 * every tool and would attribute every route to every tool.
 */
import { join, relative, sep } from "node:path";
import ts from "typescript";

export type Host = "api" | "reports";

/** A VRM operation as the code names it. Path placeholders are `{name}` or `{}`. */
export interface Endpoint {
  readonly host: Host;
  readonly method: string;
  readonly path: string;
}

export interface RouteLike {
  readonly host: Host;
  readonly method: string;
  readonly path: string;
  readonly internal?: boolean;
  readonly write?: boolean;
}

export type RouteTable = Readonly<Record<string, RouteLike>>;

export interface ToolEntry {
  readonly name: string;
  readonly kind: "tool" | "legacy";
  /** Repository-relative path with forward slashes. */
  readonly file: string;
  readonly node: ts.Node;
}

export interface AnalyzerOptions {
  readonly program: ts.Program;
  readonly routes: RouteTable;
  /** Repository root; only declarations under <root>/src are followed. */
  readonly rootDir: string;
}

const TOOL_NAME = /^vrm_[a-z0-9_]+$/;

/** Files whose declarations are never followed (see the module comment). */
export function isOpaque(file: string): boolean {
  return /^src\/vrm\/[^/]+\.ts$/.test(file) || file === "src/registry.ts" || file === "src/write/gate.ts";
}

const toPosix = (path: string) => path.split(sep).join("/");

export function repoPath(rootDir: string, fileName: string): string {
  return toPosix(relative(rootDir, fileName));
}

/** Builds a program over the non-test sources of the project, with the project's compiler options. */
export function createProjectProgram(rootDir: string): ts.Program {
  const configFile = join(rootDir, "tsconfig.json");
  const read = ts.readConfigFile(configFile, (path) => ts.sys.readFile(path));
  if (read.error !== undefined) throw new Error(`Cannot read ${configFile}`, { cause: read.error });
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, rootDir);
  const sources = parsed.fileNames.filter(
    (file) => repoPath(rootDir, file).startsWith("src/") && !file.endsWith(".test.ts")
  );
  return ts.createProgram(sources, parsed.options);
}

const placeholder = /^\{[^}]*\}$/;

/** True when two path templates name the same path; any placeholder matches any segment. */
export function pathsMatch(left: string, right: string): boolean {
  const a = left.split("/");
  const b = right.split("/");
  return (
    a.length === b.length &&
    a.every((segment, i) => segment === b[i] || placeholder.test(segment) || placeholder.test(b[i] as string))
  );
}

/** The text of a template literal with every substitution replaced by "{}". */
export function templateText(node: ts.TemplateExpression): string {
  return node.head.text + node.templateSpans.map((span) => `{}${span.literal.text}`).join("");
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isAsExpression(current) || ts.isParenthesizedExpression(current) || ts.isSatisfiesExpression(current)) {
    current = current.expression;
  }
  return current;
}

const isFunctionLike = (node: ts.Node) => ts.isArrowFunction(node) || ts.isFunctionExpression(node);

/** The part of a declaration worth walking, or undefined when it is not followed. */
export function followTarget(declaration: ts.Declaration): ts.Node | undefined {
  if (ts.isFunctionDeclaration(declaration) || ts.isMethodDeclaration(declaration)) return declaration.body;
  if (
    (ts.isVariableDeclaration(declaration) ||
      ts.isPropertyAssignment(declaration) ||
      ts.isPropertyDeclaration(declaration)) &&
    declaration.initializer !== undefined
  ) {
    const value = unwrap(declaration.initializer);
    return isFunctionLike(value) || ts.isStringLiteralLike(value) ? value : undefined;
  }
  return undefined;
}

/** The name of a property; "" for a computed name, the only kind without text. */
const propertyName = (node: ts.PropertyName): string => (node as { readonly text?: string }).text ?? "";

function nameAndHandler(node: ts.ObjectLiteralExpression): { name: string; handler: ts.Node } | undefined {
  const properties = new Map(
    node.properties
      .filter((property) => ts.isPropertyAssignment(property) || ts.isMethodDeclaration(property))
      .map((property) => [propertyName(property.name), property])
  );
  const name = properties.get("name");
  const value = name !== undefined && ts.isPropertyAssignment(name) ? name.initializer : undefined;
  if (value === undefined || !ts.isStringLiteral(value) || !TOOL_NAME.test(value.text)) return undefined;
  const handler = properties.get("handler");
  if (handler !== undefined && ts.isPropertyAssignment(handler))
    return { name: value.text, handler: handler.initializer };
  return properties.has("plan") ? { name: value.text, handler: node } : undefined;
}

/** Every new-style tool definition and legacy handler entry in the program's src/ files. */
export function findToolEntries(program: ts.Program, rootDir: string): ToolEntry[] {
  const entries: ToolEntry[] = [];
  for (const source of program.getSourceFiles()) {
    const file = repoPath(rootDir, source.fileName);
    if (source.isDeclarationFile || !file.startsWith("src/") || file.endsWith(".test.ts")) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isObjectLiteralExpression(node)) {
        const found = nameAndHandler(node);
        if (found !== undefined) entries.push({ name: found.name, kind: "tool", file, node: found.handler });
      } else if (ts.isPropertyAssignment(node) && isFunctionLike(node.initializer)) {
        const key = propertyName(node.name);
        if (TOOL_NAME.test(key)) entries.push({ name: key, kind: "legacy", file, node: node.initializer });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return entries;
}

const endpointKey = (endpoint: Endpoint) => `${endpoint.host} ${endpoint.method} ${endpoint.path}`;

/** Endpoints a string from the code refers to: a route id, or a literal API path. */
export function endpointsForLiteral(text: string, routes: RouteTable): Endpoint[] {
  const visible = Object.entries(routes).filter(([, route]) => route.internal !== true);
  const byId = visible.find(([id]) => id === text);
  if (byId !== undefined) return [{ host: byId[1].host, method: byId[1].method, path: byId[1].path }];
  return visible
    .filter(([, route]) => pathsMatch(route.path, text))
    .map(([, route]) => ({ host: route.host, method: route.method, path: text }));
}

/** Endpoints reachable from `start`, sorted and without duplicates. */
export function endpointsReachableFrom(start: ts.Node, options: AnalyzerOptions): Endpoint[] {
  const checker = options.program.getTypeChecker();
  const found = new Map<string, Endpoint>();
  const visited = new Set<ts.Node>();
  const add = (text: string) => {
    for (const endpoint of endpointsForLiteral(text, options.routes)) found.set(endpointKey(endpoint), endpoint);
  };
  const follow = (identifier: ts.Identifier) => {
    let symbol = checker.getSymbolAtLocation(identifier);
    if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) symbol = checker.getAliasedSymbol(symbol);
    for (const declaration of symbol?.declarations ?? []) {
      const source = declaration.getSourceFile();
      const file = repoPath(options.rootDir, source.fileName);
      if (source.isDeclarationFile || !file.startsWith("src/") || isOpaque(file)) continue;
      const target = followTarget(declaration);
      if (target !== undefined) walk(target);
    }
  };
  const walk = (node: ts.Node): void => {
    if (visited.has(node) || ts.isTypeNode(node)) return;
    visited.add(node);
    if (ts.isStringLiteralLike(node)) add(node.text);
    else if (ts.isTemplateExpression(node)) add(templateText(node));
    else if (ts.isIdentifier(node)) follow(node);
    ts.forEachChild(node, walk);
  };
  walk(start);
  return [...found.values()].sort((a, b) => endpointKey(a).localeCompare(endpointKey(b)));
}

/**
 * Endpoints per tool name. A name with a new-style definition uses only that definition; the
 * legacy handler entry counts only while no new definition exists (strangler).
 */
export function analyzeToolRoutes(options: AnalyzerOptions): Map<string, Endpoint[]> {
  const entries = findToolEntries(options.program, options.rootDir);
  const result = new Map<string, Endpoint[]>();
  for (const name of [...new Set(entries.map((entry) => entry.name))].sort()) {
    const own = entries.filter((entry) => entry.name === name);
    const preferred = own.some((entry) => entry.kind === "tool") ? own.filter((entry) => entry.kind === "tool") : own;
    const merged = new Map<string, Endpoint>();
    for (const entry of preferred) {
      for (const endpoint of endpointsReachableFrom(entry.node, options)) merged.set(endpointKey(endpoint), endpoint);
    }
    result.set(
      name,
      [...merged.values()].sort((a, b) => endpointKey(a).localeCompare(endpointKey(b)))
    );
  }
  return result;
}
