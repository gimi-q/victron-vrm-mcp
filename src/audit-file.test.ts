import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { auditFileSink } from "./audit-file.js";
import { ConfigError } from "./config.js";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "vrm-audit-"));
  dirs.push(dir);
  return dir;
};

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("auditFileSink", () => {
  it("creates the file owner-only at startup and appends one line per entry", () => {
    const file = join(tempDir(), "audit.log");
    const sink = auditFileSink(file);
    expect(readFileSync(file, "utf8")).toBe("");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    sink('{"a":1}');
    sink('{"b":2}');
    expect(readFileSync(file, "utf8")).toBe('{"a":1}\n{"b":2}\n');
  });

  it("recreates a removed file owner-only on the next line", () => {
    const file = join(tempDir(), "audit.log");
    const sink = auditFileSink(file);
    rmSync(file);
    sink("x");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(readFileSync(file, "utf8")).toBe("x\n");
  });

  it("refuses to start when the file cannot be opened", () => {
    const file = join(tempDir(), "missing-dir", "audit.log");
    expect(() => auditFileSink(file)).toThrow(ConfigError);
    expect(() => auditFileSink(file)).toThrow(
      new RegExp(
        `^Invalid configuration: VRM_AUDIT_LOG \\(${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\) cannot be opened for appending: ENOENT`
      )
    );
  });
});
