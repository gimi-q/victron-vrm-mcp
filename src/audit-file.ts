/**
 * VRM_AUDIT_LOG: appends the write audit lines (src/write/audit.ts) to a file. Node only, so it is
 * wired by the CLI and never reached from the portable core or the Worker.
 */
import { constants, fstatSync, openSync, writeSync } from "node:fs";
import { ConfigError } from "./config.js";

const OPEN_FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;

function refuse(path: string, why: string): ConfigError {
  return new ConfigError(`Invalid configuration: VRM_AUDIT_LOG (${path}) ${why}`);
}

/**
 * Opens the file once at startup and keeps it open, so a bad path fails before any write can
 * happen and a later rename or symlink swap cannot redirect the audit lines. A symlink, anything
 * but a regular file, and a file that group or others may access are refused.
 */
export function auditFileSink(path: string): (line: string) => void {
  let fd: number;
  try {
    fd = openSync(path, OPEN_FLAGS, 0o600);
  } catch (error) {
    throw refuse(path, `cannot be opened for appending: ${(error as Error).message}`);
  }
  const stat = fstatSync(fd);
  if (!stat.isFile()) throw refuse(path, "is not a regular file");
  if ((stat.mode & 0o077) !== 0) {
    throw refuse(path, `is accessible to group or others (mode ${(stat.mode & 0o777).toString(8)}); chmod 600 it`);
  }
  return (line) => {
    writeSync(fd, `${line}\n`);
  };
}
