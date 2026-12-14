import {
  chmodSync,
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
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
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("auditFileSink", () => {
  it("creates the file owner-only at startup and appends one line per entry", () => {
    const file = join(tempDir(), "audit.log");
    const sink = auditFileSink(file);
    const fd = openSync(file, "r");
    try {
      expect(fstatSync(fd).mode & 0o777).toBe(0o600);
      expect(readFileSync(fd, "utf8")).toBe("");
    } finally {
      closeSync(fd);
    }
    sink('{"a":1}');
    sink('{"b":2}');
    expect(readFileSync(file, "utf8")).toBe('{"a":1}\n{"b":2}\n');
  });

  it("appends to an existing owner-only file", () => {
    const file = join(tempDir(), "audit.log");
    writeFileSync(file, "old\n", { mode: 0o600 });
    auditFileSink(file)("new");
    expect(readFileSync(file, "utf8")).toBe("old\nnew\n");
  });

  it("keeps writing to the file it opened, even if the path is replaced later", () => {
    const dir = tempDir();
    const file = join(dir, "audit.log");
    const sink = auditFileSink(file);
    rmSync(file);
    symlinkSync(join(dir, "elsewhere"), file);
    sink("x");
    expect(() => statSync(join(dir, "elsewhere"))).toThrow(/ENOENT/);
  });

  it.each([0o644, 0o640, 0o604, 0o660])("refuses an existing file that group or others can access (%o)", (mode) => {
    const file = join(tempDir(), "audit.log");
    writeFileSync(file, "");
    chmodSync(file, mode);
    expect(() => auditFileSink(file)).toThrow(ConfigError);
    expect(() => auditFileSink(file)).toThrow(
      `Invalid configuration: VRM_AUDIT_LOG (${file}) is accessible to group or others (mode ${mode.toString(8)}); chmod 600 it`
    );
  });

  it("refuses a symlink, even to an owner-only file", () => {
    const dir = tempDir();
    const target = join(dir, "real.log");
    writeFileSync(target, "", { mode: 0o600 });
    const link = join(dir, "audit.log");
    symlinkSync(target, link);
    expect(() => auditFileSink(link)).toThrow(
      new RegExp(`^Invalid configuration: VRM_AUDIT_LOG \\(${escape(link)}\\) cannot be opened for appending: ELOOP`)
    );
  });

  it("refuses something that is not a regular file", () => {
    expect(() => auditFileSink("/dev/null")).toThrow(
      "Invalid configuration: VRM_AUDIT_LOG (/dev/null) is not a regular file"
    );
  });

  it("refuses to start when the file cannot be opened", () => {
    const file = join(tempDir(), "missing-dir", "audit.log");
    expect(() => auditFileSink(file)).toThrow(ConfigError);
    expect(() => auditFileSink(file)).toThrow(
      new RegExp(`^Invalid configuration: VRM_AUDIT_LOG \\(${escape(file)}\\) cannot be opened for appending: ENOENT`)
    );
  });
});
