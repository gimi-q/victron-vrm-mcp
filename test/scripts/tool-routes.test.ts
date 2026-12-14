import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  analyzeToolRoutes,
  createProjectProgram,
  endpointsForLiteral,
  endpointsReachableFrom,
  findToolEntries,
  followTarget,
  isOpaque,
  pathsMatch,
  repoPath,
  templateText
} from "../../scripts/lib/tool-routes.js";
import type { AnalyzerOptions, RouteTable } from "../../scripts/lib/tool-routes.js";

const ROUTES: RouteTable = {
  "auth.demo": { host: "api", method: "GET", path: "/auth/loginAsDemo", internal: true },
  "users.me": { host: "api", method: "GET", path: "/users/me" },
  "sites.stats": { host: "api", method: "GET", path: "/installations/{idSite}/stats" },
  "sites.widget": { host: "api", method: "GET", path: "/installations/{idSite}/widgets/{widget}" },
  "sites.tags": { host: "api", method: "GET", path: "/installations/{idSite}/tags" },
  "users.lookup": { host: "api", method: "POST", path: "/users/{idUser}/get-site-id" },
  "reports.download": { host: "reports", method: "GET", path: "/download" },
  "write.tags": { host: "api", method: "PUT", path: "/installations/{idSite}/tags", write: true }
};

/**
 * A miniature project with every shape the analyser must handle. Each tool's comment says what
 * it proves.
 */
const FIXTURE: Record<string, string> = {
  "tsconfig.json": JSON.stringify({
    compilerOptions: { target: "ES2023", module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true },
    include: ["src/**/*.ts", "outside/**/*.ts"]
  }),
  "src/vrm/core.ts": [
    "// Opaque: serves every tool, so the route id here must not count for anyone.",
    'export function request(route: string): string { return route + "users.me"; }'
  ].join("\n"),
  "src/endpoints.ts": [
    'import { request } from "./vrm/core.js";',
    'const TAGS_ROUTE = "sites.tags" as const;',
    'const EVERYTHING = ["/users/me", "sites.stats"];',
    'export function getMe(): string { return request("users.me"); }',
    "export const getTags = () => request(TAGS_ROUTE);",
    "export function listAll(): string[] { return EVERYTHING; }",
    'export function viaReports(): string { return request("reports.download"); }',
    'export function demo(): string { return request("auth.demo"); }',
    'export function loop(n: number): string { return n > 0 ? loop(n - 1) : "users.me"; }'
  ].join("\n"),
  "src/ambient.d.ts": 'declare const AMBIENT_ROUTE = "sites.stats";',
  "src/legacy-client.ts": [
    'const ALLOWED = ["/users/me", "/installations/1/tags"];',
    "export class Client {",
    "  private base = '';",
    "  private get(path: string): string { return ALLOWED.includes(path) ? `${this.base}${path}` : ''; }",
    "  stats(id: number): string { return this.get(`/installations/${id}/stats`); }",
    "  graph(id: number): string { return this.get(`/installations/${id}/widgets/Graph`); }",
    '  me(): string { return this.get("/users/me"); }',
    "}"
  ].join("\n"),
  "src/tools.ts": [
    'import { getMe, getTags, listAll, viaReports, demo, loop } from "./endpoints.js";',
    'import { outsideRoute } from "../outside/helpers.js";',
    'import { Client } from "./legacy-client.js";',
    "const defineTool = <T>(def: T): T => def;",
    "// Imported function with a route id; also references a type that must not be followed.",
    'export const me = defineTool({ name: "vrm_me", handler: (client: Client) => getMe() + String(client) });',
    "// Arrow function constant holding a string constant.",
    'export const tags = defineTool({ name: "vrm_tags", handler: () => getTags() });',
    "// Array constants are not followed, so nothing is found.",
    'export const all = defineTool({ name: "vrm_all", handler: () => listAll() });',
    "// Reports host, and the internal demo route which is never reported.",
    'export const both = defineTool({ name: "vrm_both", handler: () => viaReports() + demo() });',
    "// Not a tool: no handler, or a name without the vrm_ prefix.",
    'export const spec = { name: "vrm_spec_only", title: "x" };',
    'export const other = defineTool({ name: "other_tool", handler: () => getMe() });',
    "// New-style definition of a name that also has a legacy entry: the new one wins.",
    'export const statsNew = defineTool({ name: "vrm_stats", handler: () => getMe() });',
    "export const LEGACY = {",
    "  vrm_stats: (client: Client) => client.stats(1),",
    "  vrm_graph: (client: Client) => client.graph(1),",
    '  "vrm_me_legacy": function (client: Client) { return client.me(); },',
    "  vrm_not_a_function: 42,",
    "  [`vrm_computed`]: (client: Client) => client.me(),",
    "  notATool: (client: Client) => client.me()",
    "};",
    "// Second definition site for the same new-style name is merged.",
    'export const graphNew = defineTool({ name: "vrm_graph", handler: () => getMe() });',
    'export const graphNew2 = defineTool({ name: "vrm_graph", handler: () => getTags() });',
    "// A name that is not a string literal, a shorthand handler and a spread are not entries.",
    'const vrm_ident_name = "x";',
    "const handler = () => getMe();",
    "const extra = {};",
    "export const short = defineTool({ name: vrm_ident_name, handler, ...extra });",
    "// A tool name under another key is not a tool name.",
    'export const wrongKey = defineTool({ title: "vrm_wrong_key", handler: () => getMe() });',
    "// Strings in no particular order, some repeated.",
    'export const sorted = defineTool({ name: "vrm_sorted", handler: () => ["reports.download", "users.me", "sites.tags", "users.me"] });',
    "// Declarations outside src/ and in declaration files are not followed.",
    'export const outside = defineTool({ name: "vrm_outside_call", handler: () => outsideRoute() + AMBIENT_ROUTE });',
    "// A reference in a type position is not a call.",
    'export const typeOnly = defineTool({ name: "vrm_type_only", handler: (x: ReturnType<typeof getTags>) => String(x) });',
    "// Recursion terminates.",
    'export const recursive = defineTool({ name: "vrm_loop", handler: () => loop(1) });',
    "// An identifier that resolves to nothing.",
    "// @ts-expect-error -- deliberately undeclared",
    'export const unresolved = defineTool({ name: "vrm_unresolved", handler: () => String(undeclaredThing) });',
    "// A write tool (no handler, a plan): the whole literal is walked, methods included.",
    'export const write = { name: "vrm_write_probe", readTool: "vrm_me", read: () => getTags(), plan() { return { route: "write.tags" }; } };',
    "// A handler written as a method is not a handler; without a plan this is no tool.",
    'export const methodHandler = { name: "vrm_method_handler", handler() { return getMe(); } };'
  ].join("\n"),
  "src/tools.test.ts": 'export const t = { name: "vrm_from_test", handler: () => "users.me" };',
  "outside/elsewhere.ts": 'export const x = { name: "vrm_outside", handler: () => "users.me" };',
  "outside/helpers.ts": 'export function outsideRoute(): string { return "sites.stats"; }'
};

let root: string;
let options: AnalyzerOptions;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "tool-routes-"));
  for (const [file, text] of Object.entries(FIXTURE)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  const program = createProjectProgram(root);
  // A test file and a file outside src/ are added on purpose: findToolEntries must skip both.
  const withOutside = ts.createProgram(
    [...program.getRootFileNames(), join(root, "src/tools.test.ts"), join(root, "outside/elsewhere.ts")],
    program.getCompilerOptions()
  );
  options = { program: withOutside, routes: ROUTES, rootDir: root };
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("pathsMatch", () => {
  it("matches equal paths and placeholders on either side", () => {
    expect(pathsMatch("/users/me", "/users/me")).toBe(true);
    expect(pathsMatch("/installations/{idSite}/stats", "/installations/{}/stats")).toBe(true);
    expect(pathsMatch("/installations/{}/stats", "/installations/{idSite}/stats")).toBe(true);
    expect(pathsMatch("/installations/{idSite}/widgets/{widget}", "/installations/{}/widgets/Graph")).toBe(true);
  });

  it("rejects different literals and different lengths", () => {
    expect(pathsMatch("/users/me", "/users/you")).toBe(false);
    expect(pathsMatch("/installations/{idSite}/stats", "/installations/{idSite}/stats/x")).toBe(false);
    expect(pathsMatch("/installations/{idSite}", "/installations/{idSite}/stats")).toBe(false);
    expect(pathsMatch("/{a}x/b", "/y/b")).toBe(false);
  });
});

describe("isOpaque and repoPath", () => {
  it("treats the request core and the registry as opaque", () => {
    expect(isOpaque("src/vrm/http.ts")).toBe(true);
    expect(isOpaque("src/registry.ts")).toBe(true);
    expect(isOpaque("src/write/gate.ts")).toBe(true);
    expect(isOpaque("src/write/alarms.ts")).toBe(false);
    expect(isOpaque("src/vrm/endpoints/users.ts")).toBe(false);
    expect(isOpaque("src/legacy/register.ts")).toBe(false);
    expect(isOpaque("src/vrm/http.test.tsx")).toBe(false);
    expect(isOpaque("lib/src/vrm/http.ts")).toBe(false);
  });

  it("gives repository-relative paths with forward slashes", () => {
    expect(repoPath("/repo", "/repo/src/a.ts")).toBe("src/a.ts");
  });
});

describe("endpointsForLiteral", () => {
  it("resolves a route id to its route", () => {
    expect(endpointsForLiteral("users.me", ROUTES)).toEqual([{ host: "api", method: "GET", path: "/users/me" }]);
    expect(endpointsForLiteral("reports.download", ROUTES)).toEqual([
      { host: "reports", method: "GET", path: "/download" }
    ]);
  });

  it("resolves a literal path to the matching route, keeping the concrete path", () => {
    expect(endpointsForLiteral("/installations/{}/widgets/Graph", ROUTES)).toEqual([
      { host: "api", method: "GET", path: "/installations/{}/widgets/Graph" }
    ]);
  });

  it("ignores internal routes, unknown paths and other strings", () => {
    expect(endpointsForLiteral("auth.demo", ROUTES)).toEqual([]);
    expect(endpointsForLiteral("/auth/loginAsDemo", ROUTES)).toEqual([]);
    expect(endpointsForLiteral("/nowhere", ROUTES)).toEqual([]);
    expect(endpointsForLiteral("users/me", ROUTES)).toEqual([]);
    expect(endpointsForLiteral("toString", ROUTES)).toEqual([]);
  });
});

describe("templateText and followTarget", () => {
  const parse = (text: string) => ts.createSourceFile("x.ts", text, ts.ScriptTarget.Latest, true);
  const first = <T extends ts.Node>(text: string, test: (node: ts.Node) => node is T): T => {
    let found: T | undefined;
    const visit = (node: ts.Node): void => {
      if (found === undefined && test(node)) found = node;
      ts.forEachChild(node, visit);
    };
    visit(parse(text));
    if (found === undefined) throw new Error("not found");
    return found;
  };

  it("replaces every substitution with {}", () => {
    expect(templateText(first("`/a/${x}/b/${y}`", ts.isTemplateExpression))).toBe("/a/{}/b/{}");
    expect(templateText(first("`${x}${y}`", ts.isTemplateExpression))).toBe("{}{}");
  });

  it("follows function and method bodies", () => {
    const fn = first("function f() { return 1; }", ts.isFunctionDeclaration);
    expect(followTarget(fn)).toBe(fn.body);
    const method = first("class C { m() { return 1; } }", ts.isMethodDeclaration);
    expect(followTarget(method)).toBe(method.body);
  });

  it("follows initialisers that are functions or strings, through as, satisfies and parentheses", () => {
    const arrow = first("const f = ((() => 1) as unknown) satisfies unknown;", ts.isVariableDeclaration);
    expect(ts.isArrowFunction(followTarget(arrow) as ts.Node)).toBe(true);
    const fnExpr = first("const o = { p: function () { return 1; } };", ts.isPropertyAssignment);
    expect(ts.isFunctionExpression(followTarget(fnExpr) as ts.Node)).toBe(true);
    const text = first('class C { p = "users.me" as const; }', ts.isPropertyDeclaration);
    expect((followTarget(text) as ts.StringLiteral).text).toBe("users.me");
    const template = first("const t = `users.me`;", ts.isVariableDeclaration);
    expect(ts.isNoSubstitutionTemplateLiteral(followTarget(template) as ts.Node)).toBe(true);
  });

  it("does not follow data, missing initialisers or other declarations", () => {
    expect(followTarget(first('const a = ["/users/me"];', ts.isVariableDeclaration))).toBeUndefined();
    expect(followTarget(first("const o = { a: 1 };", ts.isVariableDeclaration))).toBeUndefined();
    expect(followTarget(first("let a: string;", ts.isVariableDeclaration))).toBeUndefined();
    expect(followTarget(first("class C { p?: string; }", ts.isPropertyDeclaration))).toBeUndefined();
    expect(followTarget(first("class C {}", ts.isClassDeclaration))).toBeUndefined();
    expect(followTarget(first("function f(p = 1) { return p; }", ts.isParameter))).toBeUndefined();
    expect(followTarget(first('function f(p = "users.me") { return p; }', ts.isParameter))).toBeUndefined();
    expect(followTarget(first("interface I { m(): void }", ts.isMethodSignature))).toBeUndefined();
  });
});

describe("findToolEntries", () => {
  it("finds new-style and legacy entries in src/ only, skipping tests, non-tools and declaration files", () => {
    const entries = findToolEntries(options.program, root).map((entry) => `${entry.kind}:${entry.name}:${entry.file}`);
    expect(entries.sort()).toEqual(
      [
        "tool:vrm_me:src/tools.ts",
        "tool:vrm_tags:src/tools.ts",
        "tool:vrm_all:src/tools.ts",
        "tool:vrm_both:src/tools.ts",
        "tool:vrm_stats:src/tools.ts",
        "legacy:vrm_stats:src/tools.ts",
        "legacy:vrm_graph:src/tools.ts",
        "legacy:vrm_me_legacy:src/tools.ts",
        "tool:vrm_graph:src/tools.ts",
        "tool:vrm_graph:src/tools.ts",
        "tool:vrm_sorted:src/tools.ts",
        "tool:vrm_outside_call:src/tools.ts",
        "tool:vrm_type_only:src/tools.ts",
        "tool:vrm_loop:src/tools.ts",
        "tool:vrm_unresolved:src/tools.ts",
        "tool:vrm_write_probe:src/tools.ts"
      ].sort()
    );
  });
});

describe("endpointsReachableFrom and analyzeToolRoutes", () => {
  it("attributes routes per tool through imports, constants, methods and templates", () => {
    const usage = Object.fromEntries(
      [...analyzeToolRoutes(options)].map(([name, endpoints]) => [
        name,
        endpoints.map((e) => `${e.host} ${e.method} ${e.path}`)
      ])
    );
    expect(usage).toEqual({
      vrm_all: [],
      vrm_both: ["reports GET /download"],
      vrm_graph: ["api GET /installations/{idSite}/tags", "api GET /users/me"],
      vrm_loop: ["api GET /users/me"],
      vrm_me: ["api GET /users/me"],
      vrm_me_legacy: ["api GET /users/me"],
      vrm_outside_call: [],
      vrm_sorted: ["api GET /installations/{idSite}/tags", "api GET /users/me", "reports GET /download"],
      vrm_stats: ["api GET /users/me"],
      vrm_tags: ["api GET /installations/{idSite}/tags"],
      vrm_type_only: [],
      vrm_unresolved: [],
      vrm_write_probe: ["api GET /installations/{idSite}/tags", "api PUT /installations/{idSite}/tags"]
    });
  });

  it("returns tool names in sorted order", () => {
    const names = [...analyzeToolRoutes(options).keys()];
    expect(names).toEqual([...names].sort());
    expect(names[0]).toBe("vrm_all");
  });

  it("walks a legacy entry through class methods and template literals", () => {
    const legacy = findToolEntries(options.program, root).filter((entry) => entry.kind === "legacy");
    const reach = (name: string) =>
      endpointsReachableFrom(legacy.find((entry) => entry.name === name)?.node as ts.Node, options).map((e) => e.path);
    expect(reach("vrm_stats")).toEqual(["/installations/{}/stats"]);
    expect(reach("vrm_graph")).toEqual(["/installations/{}/widgets/Graph"]);
  });

  it("sorts the endpoints of one entry and drops duplicates", () => {
    const entry = findToolEntries(options.program, root).find((candidate) => candidate.name === "vrm_sorted");
    const found = endpointsReachableFrom(entry?.node as ts.Node, options).map((e) => `${e.host} ${e.path}`);
    expect(found).toEqual(["api /installations/{idSite}/tags", "api /users/me", "reports /download"]);
  });
});

describe("createProjectProgram", () => {
  it("compiles the non-test sources under src/ with the project's options", () => {
    const files = createProjectProgram(root)
      .getRootFileNames()
      .map((file) => repoPath(root, file))
      .sort();
    expect(files).toEqual([
      "src/ambient.d.ts",
      "src/endpoints.ts",
      "src/legacy-client.ts",
      "src/tools.ts",
      "src/vrm/core.ts"
    ]);
  });

  it("reports an unreadable tsconfig.json", () => {
    const broken = mkdtempSync(join(tmpdir(), "tool-routes-broken-"));
    try {
      const message = `Cannot read ${join(broken, "tsconfig.json")}`;
      writeFileSync(join(broken, "tsconfig.json"), "{ nope");
      expect(() => createProjectProgram(broken)).toThrow(message);
      expect(() => createProjectProgram(broken)).toThrow(
        expect.objectContaining({ cause: expect.objectContaining({ category: ts.DiagnosticCategory.Error }) })
      );
      rmSync(join(broken, "tsconfig.json"));
      expect(() => createProjectProgram(broken)).toThrow(message);
    } finally {
      rmSync(broken, { recursive: true, force: true });
    }
  });
});
