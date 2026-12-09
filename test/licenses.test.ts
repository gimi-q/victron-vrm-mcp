/**
 * License allowlist for what ships to users: every production package in package-lock.json
 * (lockfile v3 records each package's `license`). Dev-only tooling is not redistributed and is
 * not checked.
 *
 * Two layers:
 * - ALLOWED: the policy. Permissive licenses compatible with distributing this MIT package and
 *   its bundles (.mcpb, container image). Copyleft (GPL, LGPL, AGPL, MPL, EPL) and unknown or
 *   missing licenses fail.
 * - SHIPPED: the licenses the production tree uses today. A dependency change that brings in a
 *   new license fails until this list is updated on purpose, so it is reviewed even when the new
 *   license is allowed.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import * as z from "zod";

const ROOT = join(import.meta.dirname, "..");

const ALLOWED: readonly string[] = [
  "MIT",
  "ISC",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "0BSD",
  "BlueOak-1.0.0"
];

const SHIPPED: readonly string[] = ["Apache-2.0", "MIT"];

const LockEntry = z.object({
  version: z.string().optional(),
  license: z.string().optional(),
  dev: z.boolean().optional(),
  devOptional: z.boolean().optional()
});
const Lockfile = z.object({
  lockfileVersion: z.literal(3),
  packages: z.record(z.string(), LockEntry)
});
const PackageJson = z.object({
  license: z.string(),
  dependencies: z.record(z.string(), z.string())
});

const lock = Lockfile.parse(JSON.parse(readFileSync(join(ROOT, "package-lock.json"), "utf8")));
const pkg = PackageJson.parse(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));

interface Shipped {
  readonly name: string;
  readonly license: string | undefined;
}

/** Production packages: every lockfile entry except the root and dev or dev-optional ones. */
function productionPackages(packages: Readonly<Record<string, z.infer<typeof LockEntry>>>): Shipped[] {
  return Object.entries(packages)
    .filter(([path, entry]) => path !== "" && entry.dev !== true && entry.devOptional !== true)
    .map(([path, entry]) => ({ name: path.replace(/^.*node_modules\//, ""), license: entry.license }));
}

const production = productionPackages(lock.packages);

describe("licenses of shipped dependencies", () => {
  it("finds the production tree, including every direct dependency", () => {
    const names = production.map((entry) => entry.name);
    for (const dependency of Object.keys(pkg.dependencies)) expect(names).toContain(dependency);
  });

  it("ships only allowlisted licenses", () => {
    expect(production.filter((entry) => entry.license === undefined || !ALLOWED.includes(entry.license))).toEqual([]);
  });

  it("ships exactly the reviewed set of licenses", () => {
    expect([...new Set(production.map((entry) => entry.license))].sort()).toEqual([...SHIPPED].sort());
    for (const license of SHIPPED) expect(ALLOWED).toContain(license);
  });

  it("this package itself is under an allowlisted license", () => {
    expect(ALLOWED).toContain(pkg.license);
  });

  it("classifies lockfile entries correctly", () => {
    const sample = {
      "": { license: "MIT" },
      "node_modules/a": { license: "MIT" },
      "node_modules/a/node_modules/@s/b": { license: "GPL-3.0" },
      "node_modules/dev-only": { license: "GPL-3.0", dev: true },
      "node_modules/dev-optional": { license: "GPL-3.0", devOptional: true },
      "node_modules/unlicensed": {}
    };
    expect(productionPackages(sample)).toEqual([
      { name: "a", license: "MIT" },
      { name: "@s/b", license: "GPL-3.0" },
      { name: "unlicensed", license: undefined }
    ]);
  });
});
