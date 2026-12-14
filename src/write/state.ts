/**
 * Process-wide state of the write tier (ADR-012): the hourly write budget, the approvals already
 * used, and the key that signs approval round trips. One WriteRuntime per server factory, like
 * VrmRuntime, because the stateless HTTP transport builds a new server for every request.
 *
 * Runtime-agnostic: Web Crypto only.
 */
import type { WriteConfig } from "../config.js";
import type { VrmWriter } from "../vrm/http.js";
import type { Auditor } from "./audit.js";

export const HOUR_MS = 3_600_000;

/** Web Crypto's key type, named through the API so no DOM or Node typings are needed. */
type HmacKey = Parameters<typeof crypto.subtle.sign>[1];

export interface WriteRuntime {
  /** When each write in the last hour was sent (epoch ms, oldest first). */
  readonly sent: number[];
  /** Approval nonces already spent, with the time each stops mattering (its expiry). */
  readonly spent: Map<string, number>;
  /** HMAC key for requestState; random per process, so approvals do not survive a restart. */
  readonly key: Promise<HmacKey>;
}

export function createWriteRuntime(): WriteRuntime {
  return {
    sent: [],
    spent: new Map(),
    key: crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])
  };
}

/** Everything the write gate needs besides the tool call itself. */
export interface WriteDeps {
  readonly config: WriteConfig;
  readonly writer: VrmWriter;
  readonly runtime: WriteRuntime;
  readonly audit: Auditor;
  /** How long a human has to answer an approval request (default APPROVAL_TIMEOUT_MS). */
  readonly approvalTimeoutMs?: number;
}

function forget(runtime: WriteRuntime, now: number): void {
  while (runtime.sent.length > 0 && (runtime.sent[0] as number) <= now - HOUR_MS) runtime.sent.shift();
}

/** Seconds until one more write fits the hourly budget; 0 when one fits now. */
export function budgetWait(runtime: WriteRuntime, now: number, maxPerHour: number): number {
  forget(runtime, now);
  if (runtime.sent.length < maxPerHour) return 0;
  const oldest = runtime.sent[runtime.sent.length - maxPerHour] as number;
  return Math.ceil((oldest + HOUR_MS - now) / 1000);
}

/** Takes one write from the hourly budget; false when it is used up. */
export function takeBudget(runtime: WriteRuntime, now: number, maxPerHour: number): boolean {
  if (budgetWait(runtime, now, maxPerHour) > 0) return false;
  runtime.sent.push(now);
  return true;
}

/** Marks an approval nonce as used; false when it was used before (a replayed approval). */
export function spendNonce(runtime: WriteRuntime, nonce: string, expiresAt: number, now: number): boolean {
  for (const [old, expiry] of runtime.spent) if (expiry <= now) runtime.spent.delete(old);
  if (runtime.spent.has(nonce)) return false;
  runtime.spent.set(nonce, expiresAt);
  return true;
}
