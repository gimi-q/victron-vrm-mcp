/**
 * Human approval for one write (ADR-012): the elicitation form, reading the answer, and the signed
 * requestState that ties a modern-era answer to the exact change it approves.
 *
 * A modern client answers by calling the tool again with inputResponses and the requestState it
 * was given. Both come from the client, so the state is HMAC-signed with a per-process key and
 * binds the tool, the arguments and the planned change; it expires, and its nonce works once.
 *
 * Runtime-agnostic: Web Crypto only.
 */
import * as z from "zod";
import { sha256Hex } from "../vrm/hash.js";
import { spendNonce } from "./state.js";
import type { WriteRuntime } from "./state.js";
import type { ElicitRequestFormParams } from "@modelcontextprotocol/server";

/** The inputRequests key of the approval question. */
export const APPROVAL_KEY = "approval";
/** How long a human has to answer before the request lapses and nothing is written. */
export const APPROVAL_TIMEOUT_MS = 5 * 60_000;

export const APPROVAL_SCHEMA = {
  type: "object",
  properties: {
    approve: {
      type: "boolean",
      title: "Apply this change",
      description: "Tick to apply the change described above. Leave it unticked, decline or cancel to change nothing.",
      default: false
    }
  },
  required: ["approve"]
} as const satisfies ElicitRequestFormParams["requestedSchema"];

export function approvalRequest(message: string): ElicitRequestFormParams {
  return { mode: "form", message, requestedSchema: APPROVAL_SCHEMA };
}

/** The only content that approves: exactly { approve: true }. */
const Approved = z.strictObject({ approve: z.literal(true) });
const Answer = z.strictObject({ approve: z.boolean() });

export type Decision = "approved" | "declined" | "cancelled" | "malformed";

/** Reads an elicitation answer. Anything but an accepted { approve: true } is not an approval. */
export function decide(answer: unknown): Decision {
  const parsed = z
    .object({ action: z.enum(["accept", "decline", "cancel"]), content: z.unknown().optional() })
    .safeParse(answer);
  if (!parsed.success) return "malformed";
  if (parsed.data.action === "decline") return "declined";
  if (parsed.data.action === "cancel") return "cancelled";
  if (Approved.safeParse(parsed.data.content).success) return "approved";
  return Answer.safeParse(parsed.data.content).success ? "declined" : "malformed";
}

/** What a requestState vouches for. */
export interface Claims {
  readonly tool: string;
  /** sha256 of the arguments. */
  readonly args: string;
  /** sha256 of the planned change (request and summary). */
  readonly plan: string;
  /** Epoch ms after which the approval lapses. */
  readonly exp: number;
  readonly nonce: string;
}

const ClaimsSchema = z.strictObject({
  tool: z.string(),
  args: z.string(),
  plan: z.string(),
  exp: z.number(),
  nonce: z.string()
});

const encoder = new TextEncoder();

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array<ArrayBuffer> | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) return undefined;
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** A digest of a JSON-like value; the same value always gives the same digest. */
export function digest(value: unknown): Promise<string> {
  return sha256Hex(JSON.stringify(value));
}

export function newNonce(): string {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(16)));
}

export async function mintState(runtime: WriteRuntime, claims: Claims): Promise<string> {
  const payload = encoder.encode(JSON.stringify(claims));
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", await runtime.key, payload));
  return `${toBase64Url(payload)}.${toBase64Url(signature)}`;
}

export type StateCheck =
  | { readonly ok: true; readonly claims: Claims }
  | { readonly ok: false; readonly why: "invalid" | "expired" | "replayed" };

/**
 * Verifies a requestState: signature, expiry, and that its nonce was not used before. A valid
 * state is spent by this call, so the same approval can never send a second write.
 */
export async function checkState(runtime: WriteRuntime, state: string | undefined, now: number): Promise<StateCheck> {
  const parts = (state ?? "").split(".");
  const payload = parts.length === 2 ? fromBase64Url(parts[0] as string) : undefined;
  const signature = parts.length === 2 ? fromBase64Url(parts[1] as string) : undefined;
  if (payload === undefined || signature === undefined) return { ok: false, why: "invalid" };
  if (!(await crypto.subtle.verify("HMAC", await runtime.key, signature, payload)))
    return { ok: false, why: "invalid" };
  const claims = ClaimsSchema.parse(JSON.parse(new TextDecoder().decode(payload)));
  if (claims.exp <= now) return { ok: false, why: "expired" };
  if (!spendNonce(runtime, claims.nonce, claims.exp, now)) return { ok: false, why: "replayed" };
  return { ok: true, claims };
}
