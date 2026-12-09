/**
 * The pinned specifications in spec/ are inputs to generated docs and tests, so they must be the
 * exact bytes downloaded from the official sources. Every file under spec/ is listed in
 * spec/PINNED.json with its sha256, and every listed file exists with that hash.
 */
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { SPECS, readPins } from "../scripts/coverage-matrix.js";

const ROOT = join(import.meta.dirname, "..");
const pins = readPins(ROOT);

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [relative(ROOT, path).split("\\").join("/")];
  });
}

describe("spec pins", () => {
  it("lists every file under spec/ exactly once", () => {
    const onDisk = walk(join(ROOT, "spec")).filter((file) => file !== "spec/PINNED.json" && file !== "spec/README.md");
    const listed = pins.files.map((file) => file.path);
    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual(onDisk.sort());
  });

  it("matches every recorded sha256", () => {
    for (const file of pins.files) {
      const digest = createHash("sha256")
        .update(readFileSync(join(ROOT, file.path)))
        .digest("hex");
      expect(digest, file.path).toBe(file.sha256);
    }
  });

  it("pins only official sources over https", () => {
    const hosts = new Set(pins.files.map((file) => new URL(file.url).host));
    expect([...hosts].sort()).toEqual([
      "static.modelcontextprotocol.io",
      "vrm-api-docs.victronenergy.com",
      "vrm-reports-api.victronenergy.com"
    ]);
    expect(pins.files.every((file) => file.url.startsWith("https://"))).toBe(true);
  });

  it("pins the root file of every specification the coverage matrix reads", () => {
    for (const spec of SPECS) expect(pins.files.map((file) => file.path)).toContain(spec.root);
  });
});
