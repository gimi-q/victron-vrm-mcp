/**
 * Every route in the allowlist (src/vrm/routes.ts) is called by non-test code (release review WS4
 * F12). An unused route is reachable surface that no tool test exercises: remove it, or add the
 * tool that needs it. A route counts as used where a request names it (`route: "<id>"`). Reads the sources as text, so it is not run under Stryker's instrumented copy.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { ROUTES } from "../src/vrm/routes.js";

const SRC = join(import.meta.dirname, "..", "src");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") ? [path] : [];
  });
}

const callers = sources(SRC)
  .filter((path) => relative(SRC, path) !== join("vrm", "routes.ts"))
  .map((path) => readFileSync(path, "utf8"));

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True when `text` sends a request to `route`: a `route: "<id>"` field, nothing looser. */
function callsRoute(text: string, route: string): boolean {
  return new RegExp(`\\broute:\\s*"${escape(route)}"`).test(text);
}

describe("route allowlist", () => {
  it("scans the real sources", () => {
    expect(callers.length).toBeGreaterThan(50);
  });

  it.each(Object.keys(ROUTES))("%s is used by non-test code", (route) => {
    expect(callers.some((text) => callsRoute(text, route))).toBe(true);
  });

  // Regression WS4 F11: a bare string match counted any mention (a breaker class list, a comment)
  // as a call. Only a request field `route: "<id>"` counts.
  it("counts a route only where a request names it", () => {
    expect(callsRoute('vrm.getJson({ route: "users.me", signal })', "users.me")).toBe(true);
    expect(callsRoute('vrm.getJson({ route:"users.me" })', "users.me")).toBe(true);
    expect(callsRoute('const HEAVY = new Set(["users.me"]);', "users.me")).toBe(false);
    expect(callsRoute('// calls "users.me" once', "users.me")).toBe(false);
    expect(callsRoute('{ route: "users.me2" }', "users.me")).toBe(false);
  });
});
