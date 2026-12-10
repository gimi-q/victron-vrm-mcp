/**
 * The write audit trail (ADR-012): one JSON line per write decision, on stderr through the logger
 * and, with VRM_AUDIT_LOG, appended to a file. Lines name the tool, site, outcome and the changed
 * fields with their values, never a token: values pass through the logger's secret redaction.
 *
 * Runtime-agnostic: the file sink is injected by the Node entry (src/audit-file.ts).
 */
import { redact } from "../log.js";
import type { Logger } from "../log.js";

export const AUDIT_OUTCOMES = [
  "applied",
  "failed",
  "declined",
  "cancelled",
  "timed_out",
  "not_approved",
  "refused"
] as const;
export type AuditOutcome = (typeof AUDIT_OUTCOMES)[number];

export interface AuditEntry {
  readonly tool: string;
  readonly idSite: number;
  readonly outcome: AuditOutcome;
  readonly approval: "elicitation" | "host";
  readonly changes: readonly { readonly field: string; readonly before: unknown; readonly after: unknown }[];
  /** True or false once read back; null when nothing was written or VRM offers no read. */
  readonly verified: boolean | null;
  readonly code?: string;
  readonly httpStatus?: number;
  readonly reason?: string;
}

export interface Auditor {
  record(entry: AuditEntry): void;
}

export interface AuditOptions {
  readonly logger: Logger;
  /** Appends one line to the audit file; failures are logged, never thrown at the caller. */
  readonly file?: ((line: string) => void) | undefined;
  readonly now?: () => number;
}

export const AUDIT_MESSAGE = "vrm write audit";

export function createAuditor(options: AuditOptions): Auditor {
  const now = options.now ?? (() => Date.now());
  return {
    record: (entry) => {
      // Writes are rare and change a live system, so they are logged at warn: LOG_LEVEL=warn keeps them.
      options.logger.warn(AUDIT_MESSAGE, { audit: entry });
      if (options.file === undefined) return;
      const line = JSON.stringify(redact({ ts: new Date(now()).toISOString(), ...entry }));
      try {
        options.file(options.logger.redactSecrets(line));
      } catch (error) {
        options.logger.error("could not append to VRM_AUDIT_LOG", {
          why: error instanceof Error ? error.message : String(error)
        });
      }
    }
  };
}
