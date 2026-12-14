import { describe, expect, it } from "vitest";
import { createLogger } from "../log.js";
import { AUDIT_MESSAGE, AUDIT_OUTCOMES, createAuditor } from "./audit.js";
import type { AuditEntry } from "./audit.js";

const TOKEN = "secret-token-1234567890";
const ENTRY: AuditEntry = {
  tool: "vrm_update_site_settings",
  idSite: 7,
  outcome: "applied",
  approval: "elicitation",
  changes: [{ field: "notes", before: null, after: `pasted ${TOKEN} and Token abcdefghijkl` }],
  verified: true
};

function setup(file?: (line: string) => void) {
  const lines: string[] = [];
  const logger = createLogger({
    level: "warn",
    sink: (line) => lines.push(line),
    secrets: [TOKEN],
    now: () => new Date(0)
  });
  return { lines, auditor: createAuditor({ logger, file, now: () => Date.UTC(2026, 11, 10) }) };
}

describe("write audit", () => {
  it("knows every outcome", () => {
    expect(AUDIT_OUTCOMES).toEqual([
      "applied",
      "failed",
      "declined",
      "cancelled",
      "timed_out",
      "not_approved",
      "refused"
    ]);
    expect(AUDIT_MESSAGE).toBe("vrm write audit");
  });

  it("logs one warn line with the entry, never a token, even at LOG_LEVEL=warn", () => {
    const { lines, auditor } = setup();
    auditor.record(ENTRY);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? "")).toEqual({
      ts: "1970-01-01T00:00:00.000Z",
      level: "warn",
      msg: "vrm write audit",
      audit: {
        ...ENTRY,
        changes: [{ field: "notes", before: null, after: "pasted [REDACTED] and Token [REDACTED]" }]
      }
    });
  });

  it("appends one timestamped, redacted JSON line to the audit file", () => {
    const file: string[] = [];
    const { auditor } = setup((line) => file.push(line));
    auditor.record({ ...ENTRY, outcome: "failed", code: "forbidden", httpStatus: 403, verified: null });
    expect(file).toHaveLength(1);
    expect(file[0]).not.toContain(TOKEN);
    expect(JSON.parse(file[0] ?? "")).toEqual({
      ts: "2026-12-10T00:00:00.000Z",
      ...ENTRY,
      outcome: "failed",
      code: "forbidden",
      httpStatus: 403,
      verified: null,
      changes: [{ field: "notes", before: null, after: "pasted [REDACTED] and Token [REDACTED]" }]
    });
  });

  it("logs a failing audit file instead of failing the write", () => {
    const { lines, auditor } = setup(() => {
      throw new Error("disk full");
    });
    expect(() => {
      auditor.record(ENTRY);
    }).not.toThrow();
    expect(lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toMatchObject([
      { msg: "vrm write audit" },
      { level: "error", msg: "could not append to VRM_AUDIT_LOG", why: "disk full" }
    ]);
  });

  it("reports a non-Error failure as text", () => {
    const { lines, auditor } = setup(() => {
      throw "nope" as unknown as Error;
    });
    auditor.record(ENTRY);
    expect(JSON.parse(lines[1] ?? "")).toMatchObject({ why: "nope" });
  });

  it("uses the wall clock when no clock is given", () => {
    const file: string[] = [];
    const logger = createLogger({ level: "silent" });
    createAuditor({ logger, file: (line) => file.push(line) }).record(ENTRY);
    const ts = Date.parse((JSON.parse(file[0] ?? "") as { ts: string }).ts);
    expect(Math.abs(ts - Date.now())).toBeLessThan(60_000);
  });
});
