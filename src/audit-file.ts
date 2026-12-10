/**
 * VRM_AUDIT_LOG: appends the write audit lines (src/write/audit.ts) to a file. Node only, so it is
 * wired by the CLI and never reached from the portable core or the Worker.
 */
import { appendFileSync, closeSync, openSync } from "node:fs";
import { ConfigError } from "./config.js";

/** Opens the file once at startup, so a bad path fails before any write can happen. */
export function auditFileSink(path: string): (line: string) => void {
  try {
    closeSync(openSync(path, "a", 0o600));
  } catch (error) {
    throw new ConfigError(
      `Invalid configuration: VRM_AUDIT_LOG (${path}) cannot be opened for appending: ${(error as Error).message}`
    );
  }
  return (line) => {
    appendFileSync(path, `${line}\n`, { mode: 0o600 });
  };
}
