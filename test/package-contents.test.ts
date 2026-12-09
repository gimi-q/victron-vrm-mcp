/**
 * What `npm publish` ships. The `files` allowlist in package.json decides it, and a mistake there
 * is invisible until a user installs the package: tests, fixtures, pinned specs or a local .env
 * leaking into the tarball, or the binary missing from it. This test runs the real `npm pack`
 * logic over a throwaway project that copies our `files` list and plants one decoy of every kind
 * of file the repository holds, then checks the exact packed set. It needs no build.
 *
 * The packed source tree is deliberate: dist/*.map and dist/*.d.ts.map point at ../src, so stack
 * traces (node --enable-source-maps) and go-to-definition resolve to the TypeScript source.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as z from "zod";

const ROOT = join(import.meta.dirname, "..");
const pkg = z
  .object({ files: z.array(z.string()), bin: z.record(z.string(), z.string()) })
  .parse(JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")));

/** One file per kind that exists in the repository; only the first group may ship. */
const SHIPPED = [
  "dist/bin.js",
  "dist/index.js",
  "dist/index.d.ts",
  "dist/index.js.map",
  "dist/index.d.ts.map",
  "dist/vrm/http.js",
  "src/index.ts",
  "src/vrm/http.ts",
  "LICENSE",
  "README.md"
];
const NOT_SHIPPED = [
  "dist/server.test.js",
  "dist/server.test.d.ts",
  "src/server.test.ts",
  "src/mcp/__snapshots__/prompts.test.ts.snap",
  "test/packaging.test.ts",
  "test/fixtures/users/me.json",
  "test/__toolsnaps__/vrm_get_user_me.json",
  "test/evals/scenarios.json",
  "spec/vrm-api/openapi.json",
  "spec/schemas/server.schema.json",
  "scripts/config-doc.ts",
  "docs/TESTING.md",
  ".env",
  ".env.local",
  ".github/workflows/ci.yml",
  "coverage/coverage-summary.json",
  "reports/mutation/mutation.json",
  ".stryker-tmp/sandbox/src/index.ts",
  "stryker.config.mjs",
  "vitest.config.ts",
  "Dockerfile",
  "server.json",
  "manifest.json",
  "victron-vrm-mcp-1.0.0.mcpb",
  "sbom.cdx.json"
];

let project: string;
let packed: string[];

beforeAll(() => {
  project = mkdtempSync(join(tmpdir(), "vrm-pack-"));
  const manifest = { name: "pack-probe", version: "0.0.0", bin: pkg.bin, files: pkg.files };
  writeFileSync(join(project, "package.json"), JSON.stringify(manifest));
  for (const file of [...SHIPPED, ...NOT_SHIPPED]) {
    mkdirSync(dirname(join(project, file)), { recursive: true });
    writeFileSync(join(project, file), "x");
  }
  const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: project,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: project, npm_config_cache: join(project, ".npm-cache") }
  });
  const [result] = z.array(z.object({ files: z.array(z.object({ path: z.string() })) })).parse(JSON.parse(out));
  packed = (result?.files ?? []).map((file) => file.path).sort();
}, 60_000);

afterAll(() => {
  rmSync(project, { recursive: true, force: true });
});

describe("npm package contents (package.json files allowlist)", () => {
  it("ships exactly the build output, the source it maps to, the licence and the readme", () => {
    expect(packed).toEqual([...SHIPPED, "package.json"].sort());
  });

  it("never ships tests, snapshots, fixtures, specs, secrets or release artefacts", () => {
    for (const file of NOT_SHIPPED) expect(packed, file).not.toContain(file);
  });

  it("ships the binary the bin entry points at", () => {
    for (const target of Object.values(pkg.bin)) expect(packed).toContain(target.replace(/^\.\//, ""));
  });
});
