/**
 * ADR-012: a write route can only be sent by the write gate. Three independent locks: the
 * VrmClient every handler gets refuses write routes (src/vrm/http.test.ts), the writer is not part
 * of what a handler receives (test/invariants.test.ts), and only the gate's source calls it (here).
 * Reads the sources as text, so it is not run under Stryker's instrumented copy.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

describe("write routes are reachable only through the gate (ADR-012)", () => {
  const SRC = join(import.meta.dirname, "..", "src");
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return files(path);
      return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
    });
  const sources = files(SRC).map((path) => ({ file: relative(SRC, path), text: readFileSync(path, "utf8") }));
  const filesMatching = (pattern: RegExp) =>
    sources
      .filter((source) => pattern.test(source.text))
      .map((source) => source.file)
      .sort();

  it("scans the real sources", () => {
    expect(sources.length).toBeGreaterThan(50);
  });

  it("only src/vrm/http.ts defines executeWrite and only src/write/gate.ts calls it", () => {
    expect(filesMatching(/executeWrite/)).toEqual([join("vrm", "http.ts"), join("write", "gate.ts")]);
    const calls = sources.flatMap((source) => Array.from(source.text.matchAll(/\.executeWrite\(/g), () => source.file));
    expect(calls).toEqual([join("write", "gate.ts")]);
  });

  it("only the route table and src/write name a write route", () => {
    const named = filesMatching(/["'`]write\.[A-Za-z]+["'`]/);
    expect(named.filter((file) => file !== join("vrm", "routes.ts") && !file.startsWith(`write${sep}`))).toEqual([]);
  });

  it("the writer reaches no handler: it is read from the tool deps by the gate only", () => {
    expect(filesMatching(/\.writer\b/)).toEqual([join("write", "gate.ts")]);
  });
});
