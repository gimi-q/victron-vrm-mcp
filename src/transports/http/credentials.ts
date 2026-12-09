/**
 * Per-request VRM credentials (ADR-009 `per-request` mode and the hosted Worker).
 *
 * The admission step reads the caller's VRM token from a header, and hands it to the server
 * factory through the SDK's pass-through `authInfo` (never through the URL, a global or a log
 * line). The factory then builds a VRM client for that token only; the VRM core keys its rate
 * limiter and cache by a hash of the token, so callers never share either.
 *
 * Token kind: VRM access tokens are sent as `Token <value>`. The deprecated VRM login JWT is sent
 * as `Bearer <value>`. Many MCP clients can only send `Authorization: Bearer <value>`, so the kind
 * follows the token's shape: three dot-separated base64url segments is a JWT, anything else is an
 * access token.
 *
 * Runtime-agnostic: no Node imports.
 */
import type { TokenKind } from "../../config.js";
import type { AuthInfo, McpRequestContext } from "@modelcontextprotocol/server";

export interface VrmCredential {
  readonly token: string;
  readonly kind: TokenKind;
}

/** Visible ASCII only (no spaces or control characters), bounded length. */
/**
 * Visible ASCII without `"` and `\`: those two are escaped in JSON text, where a redaction search
 * for the raw token would miss them (release review WS1 F5). VRM tokens are hex or base64url.
 */
const TOKEN_SHAPE = /^[\x21\x23-\x5b\x5d-\x7e]{8,512}$/;
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const AUTHORIZATION = /^(token|bearer) ([^ ]+)$/i;

/** The marker client id on AuthInfo objects that carry a VRM credential. */
export const PER_REQUEST_CLIENT_ID = "vrm-per-request";

export function tokenKindFor(token: string): TokenKind {
  return JWT_SHAPE.test(token) ? "Bearer" : "Token";
}

/** A bare token header value (X-VRM-Token, x-api-key). Undefined when absent or malformed. */
export function parseTokenHeader(value: string | undefined): VrmCredential | undefined {
  if (value === undefined || !TOKEN_SHAPE.test(value)) return undefined;
  return { token: value, kind: tokenKindFor(value) };
}

/** `Authorization: Token <vrm>` or `Authorization: Bearer <vrm>`. Undefined when absent or malformed. */
export function parseAuthorizationHeader(value: string | undefined): VrmCredential | undefined {
  const match = AUTHORIZATION.exec(value ?? "");
  if (match === null) return undefined;
  const token = match[2] as string;
  if (!TOKEN_SHAPE.test(token)) return undefined;
  return { token, kind: (match[1] as string).toLowerCase() === "token" ? "Token" : tokenKindFor(token) };
}

/** Wraps a credential for the SDK's pass-through authInfo. The AuthInfo token is a fixed marker. */
export function credentialAuthInfo(credential: VrmCredential): AuthInfo {
  return {
    token: PER_REQUEST_CLIENT_ID,
    clientId: PER_REQUEST_CLIENT_ID,
    scopes: [],
    extra: { vrmCredential: credential }
  };
}

/** The credential the admission step attached to this request, if any. */
export function credentialFromContext(ctx: Partial<McpRequestContext> | undefined): VrmCredential | undefined {
  const info = ctx?.authInfo;
  if (info?.clientId !== PER_REQUEST_CLIENT_ID) return undefined;
  return info.extra?.vrmCredential as VrmCredential;
}
