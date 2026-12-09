/**
 * Repository hygiene scanners. They keep the quality gates honest:
 * - no coverage-ignore pragmas anywhere (100% coverage must be real)
 * - no skipped, focused or conditional tests, except entries in test/hygiene-allowlist.json,
 *   each with a justification
 * - process.env is read only in src/config.ts, and getConfig() is called only from src/cli.ts
 * - every .ts file is plain ASCII (non-ASCII is written as \u escapes), so invisible or
 *   reordering characters cannot hide in source (Trojan Source)
 * - the runtime-agnostic core imports no Node built-ins (also enforced by dependency-cruiser)
 * - every module has a test file of its own (or an allowlisted reason), and every tool has a
 *   toolsnap and a contract test
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { allDefinitions } from "./support/catalog.js";

const ROOT = join(import.meta.dirname, "..");

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : path.endsWith(".ts") ? [relative(ROOT, path)] : [];
  });
}

const FILES = [...walk(join(ROOT, "src")), ...walk(join(ROOT, "test")), ...walk(join(ROOT, "scripts"))].sort();
const read = (file: string) => readFileSync(join(ROOT, file), "utf8");

interface Finding {
  readonly file: string;
  readonly line: number;
  readonly pattern: string;
  readonly text: string;
}

function scan(files: readonly string[], patterns: Readonly<Record<string, RegExp>>): Finding[] {
  return files.flatMap((file) =>
    read(file)
      .split("\n")
      .flatMap((text, index) =>
        Object.entries(patterns)
          .filter(([, regex]) => regex.test(text))
          .map(([pattern]) => ({ file, line: index + 1, pattern, text: text.trim() }))
      )
  );
}

// Built with join() so this file does not match its own patterns.
const w = (...parts: string[]) => parts.join("");
const COVERAGE_PRAGMAS: Record<string, RegExp> = {
  [`v8 ${w("i", "gnore")}`]: new RegExp(`v8\\s+${w("i", "gnore")}`),
  [`istanbul ${w("i", "gnore")}`]: new RegExp(`istanbul\\s+${w("i", "gnore")}`),
  [`c8 ${w("i", "gnore")}`]: new RegExp(`c8\\s+${w("i", "gnore")}`)
};

/** Modifiers that may sit between the test function and the banned member (concurrent, each(...), ...). */
const CHAIN = String.raw`(\.(concurrent|sequential|shuffle|fails|each\([^)]*\)|for\([^)]*\)))*`;
const SKIPS: Record<string, RegExp> = {
  [".skip"]: new RegExp(`\\b(it|test|describe|suite|bench)${CHAIN}\\.${w("s", "kip")}\\b`),
  [".only"]: new RegExp(`\\b(it|test|describe|suite|bench)${CHAIN}\\.${w("o", "nly")}\\b`),
  [".todo"]: new RegExp(`\\b(it|test|describe)${CHAIN}\\.${w("t", "odo")}\\b`),
  ["skipIf/runIf"]: new RegExp(`\\.(${w("s", "kipIf")}|${w("r", "unIf")})\\(`),
  ["context skip call"]: new RegExp(`\\b(ctx|context|t)\\.${w("s", "kip")}\\(`)
};

const Allowlist = z.object({
  $comment: z.string(),
  entries: z.array(z.object({ file: z.string(), pattern: z.string(), justification: z.string().min(20) }).strict())
});
const allowlist = Allowlist.parse(JSON.parse(read("test/hygiene-allowlist.json")));
const allowed = (finding: Finding) =>
  allowlist.entries.some((entry) => entry.file === finding.file && entry.pattern === finding.pattern);

describe("hygiene", () => {
  it("scans a meaningful set of files", () => {
    expect(FILES.length).toBeGreaterThan(50);
    expect(FILES).toContain("src/vrm/http.ts");
  });

  it("has no coverage-ignore pragmas", () => {
    expect(scan(FILES, COVERAGE_PRAGMAS)).toEqual([]);
  });

  it("has no skipped, focused or conditional tests outside the justified allowlist", () => {
    expect(scan(FILES, SKIPS).filter((finding) => !allowed(finding))).toEqual([]);
  });

  it("has no stale allowlist entries", () => {
    const findings = scan(FILES, SKIPS);
    const stale = allowlist.entries.filter(
      (entry) => !findings.some((f) => f.file === entry.file && f.pattern === entry.pattern)
    );
    expect(stale).toEqual([]);
  });

  it("the scanners catch what they are meant to", () => {
    const hit = (patterns: Record<string, RegExp>, text: string) =>
      Object.values(patterns).some((regex) => regex.test(text));
    for (const text of [
      `it.${w("s", "kip")}("x")`,
      `describe.${w("o", "nly")}(`,
      `it.each([1]).${w("s", "kip")}(`,
      `test.${w("s", "kipIf")}(true)`,
      `it.${w("t", "odo")}("later")`,
      `ctx.${w("s", "kip")}()`,
      `it.concurrent.${w("s", "kip")}("x")`,
      `describe.sequential.${w("o", "nly")}(`,
      `it.concurrent.each([1]).${w("o", "nly")}(`,
      `test.for([1]).${w("s", "kip")}(`,
      `describe.concurrent.${w("t", "odo")}("later")`,
      `describe.${w("s", "kipIf")}(true)`
    ]) {
      expect(hit(SKIPS, text), text).toBe(true);
    }
    for (const text of ["it('skips nothing')", "const skip = 1;", "skipped.length", "onlyOnce()"])
      expect(hit(SKIPS, text), text).toBe(false);
    expect(hit(COVERAGE_PRAGMAS, `/* ${w("i", "stanbul")} ${w("i", "gnore")} next */`)).toBe(true);
    expect(hit(COVERAGE_PRAGMAS, `// c8 ${w("i", "gnore")} start`)).toBe(true);
  });

  it("reads process.env only in src/config.ts and calls getConfig only from src/cli.ts", () => {
    const sources = FILES.filter((file) => file.startsWith("src/") && !file.endsWith(".test.ts"));
    const env = scan(sources, { "process.env": /process\.env/ }).filter((f) => f.file !== "src/config.ts");
    const getConfig = scan(sources, { "getConfig(": /\bgetConfig\(/ }).filter(
      (f) => !["src/config.ts", "src/cli.ts"].includes(f.file)
    );
    expect([...env, ...getConfig]).toEqual([]);
  });

  it("keeps every TypeScript file plain ASCII", () => {
    // eslint-disable-next-line no-control-regex -- TAB, LF and CR are the allowed characters, listed on purpose
    expect(scan(FILES, { "non-ASCII": /[^\x09\x0A\x0D\x20-\x7E]/ })).toEqual([]);
  });

  it("keeps the portable core free of Node built-ins", () => {
    const portable = FILES.filter(
      (file) =>
        /^src\/(vrm|tools|dto)\/|^src\/(sanitize|time|units|log|json-schema|registry|toolsets)\.ts$/.test(file) &&
        !file.endsWith(".test.ts")
    );
    expect(portable.length).toBeGreaterThan(20);
    expect(
      scan(portable, {
        "node: import": /from\s+["']node:/,
        "process global": /\bprocess\./,
        "Buffer global": /\bBuffer\./
      })
    ).toEqual([]);
  });
});

/**
 * Modules with no test file of their own, and why that is acceptable. Each must still be covered
 * (the coverage gate is 100%); entries that no longer apply fail the stale check.
 */
const UNTESTED_MODULES: Readonly<Record<string, string>> = {
  "src/bin.ts": "One-line executable shim; run end to end in a child process by test/e2e/stdio.test.ts.",
  "scripts/widget-canary.ts":
    "Live-demo shim around runWidgetCanary, which src/vrm/endpoints/widgets.test.ts tests; runs in the scheduled live smoke."
};

/** The test file that owns a module: src/x.ts -> src/x.test.ts; scripts/[lib/]x.ts -> test/scripts/x.test.ts. */
export function ownTestFile(module: string): string {
  if (module.startsWith("scripts/"))
    return `test/scripts/${module.replace(/^scripts\/(lib\/)?/, "").replace(/\.ts$/, "")}.test.ts`;
  return module.replace(/\.ts$/, ".test.ts");
}

/** Repository-relative modules imported (by relative path) from `file`. */
function importsOf(file: string): string[] {
  return [...read(file).matchAll(/from\s+["'](\.{1,2}\/[^"']+)\.js["']/g)].map((match) =>
    relative(ROOT, join(ROOT, dirname(file), `${match[1] as string}.ts`))
  );
}

/** A tool's contract test: a test body that names the tool and checks the listed outputSchema. */
const CONTRACT_CALL = /assertMatchesOutputSchema|\bcallOk\(|\bcontract\(/;
const TEST_BODIES = /\n\s*(?:it|test)(?:\.\w+)*(?:\([^\n]*?\))?\(/;

describe("test ownership", () => {
  const modules = FILES.filter(
    (file) => (file.startsWith("src/") || file.startsWith("scripts/")) && !file.endsWith(".test.ts")
  );
  const tests = FILES.filter((file) => file.endsWith(".test.ts"));
  const imported = new Set(tests.flatMap(importsOf));

  it("maps modules to their own test file", () => {
    expect(ownTestFile("src/vrm/http.ts")).toBe("src/vrm/http.test.ts");
    expect(ownTestFile("scripts/lib/openapi.ts")).toBe("test/scripts/openapi.test.ts");
    expect(ownTestFile("scripts/config-doc.ts")).toBe("test/scripts/config-doc.test.ts");
    expect(importsOf("test/hygiene.test.ts")).toEqual(["test/support/catalog.ts"]);
    expect(importsOf("test/dual-era.test.ts")).toContain("test/support/clients.ts");
  });

  it("every src and scripts module has its own test file or a test that imports it directly", () => {
    const orphans = modules.filter(
      (module) => !existsSync(join(ROOT, ownTestFile(module))) && !imported.has(module) && !(module in UNTESTED_MODULES)
    );
    expect(orphans).toEqual([]);
  });

  it("has no stale untested-module entries", () => {
    const stale = Object.keys(UNTESTED_MODULES).filter(
      (module) => !modules.includes(module) || existsSync(join(ROOT, ownTestFile(module))) || imported.has(module)
    );
    expect(stale).toEqual([]);
  });

  describe("every tool", () => {
    const tools = allDefinitions().map((def) => def.name);
    const bodies = tests
      .filter((file) => file.startsWith("src/tools/"))
      .flatMap((file) => read(file).split(TEST_BODIES));

    it("finds the tools and their test bodies", () => {
      expect(tools.length).toBe(allDefinitions().length);
      expect(bodies.length).toBeGreaterThan(tools.length);
    });

    it.each(tools)("%s has a toolsnap", (name) => {
      expect(existsSync(join(ROOT, "test", "__toolsnaps__", `${name}.json`))).toBe(true);
    });

    it.each(tools)("%s has a contract test in src/tools", (name) => {
      expect(bodies.some((body) => body.includes(`"${name}"`) && CONTRACT_CALL.test(body))).toBe(true);
    });
  });
});
