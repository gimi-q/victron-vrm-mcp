/**
 * Request admission for the HTTP entries: everything decided from the request line and headers,
 * before any body is read or any MCP server instance is built.
 *
 * Order (the first failing check answers):
 *   1. request target parses (origin-form only)                  else 400
 *   2. /healthz and /readyz (GET/HEAD), answered here             no Host check, see below
 *   3. Host is in the allowlist (case-insensitive, exact)         else 403
 *   4. Origin is absent, or an allowed http(s) origin             else 403
 *   5. path is exactly /mcp (raw target, no normalisation)        else 404
 *   6. method is POST                                             else 405
 *   7. the server is not draining                                 else 503
 *   8. no credential-like query parameter                         else 400
 *   9. the client is within its rate limit                        else 429 + Retry-After
 *  10. Content-Length, when sent, is within the body limit        else 413
 *  11. the entry's authenticate() accepts the request             else its 400/401/403
 *
 * Health endpoints skip the Host check so orchestrator probes (which send the pod address as
 * Host) work; they reveal nothing but liveness and readiness.
 *
 * Every rejection is an RFC 9457 problem document with no echo of request data.
 *
 * Runtime-agnostic: no Node imports.
 */
import type { ClientRateLimiter } from "./rate-limit.js";
import type { AuthInfo, McpHandlerRequestOptions } from "@modelcontextprotocol/server";

export const MCP_PATH = "/mcp";
export const HEALTH_PATH = "/healthz";
export const READY_PATH = "/readyz";

/** The parts of a request admission looks at. Node and Workers each build one. */
export interface RequestHead {
  readonly method: string;
  /** The request-target: the raw one on Node, pathname plus search on Workers. */
  readonly target: string;
  /** A header value, or undefined when absent. */
  header(name: string): string | undefined;
  /** Rate-limit key: the remote address (Node) or CF-Connecting-IP (Workers). */
  readonly client: string;
  /** True when the request reached us over TLS (directly or via a trusted terminating proxy). */
  readonly secure: boolean;
}

/** A complete small response, written synchronously by the Node entry or wrapped in a Response. */
export interface Reply {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

export type Route = "mcp" | "healthz" | "readyz" | "other" | "invalid";

export type AuthDecision =
  { readonly ok: true; readonly authInfo?: AuthInfo } | { readonly ok: false; readonly reply: Reply };

export interface AdmissionPolicy {
  hostAllowed(host: string): boolean;
  originAllowed(origin: string): boolean;
  readonly limiter: ClientRateLimiter;
  readonly maxBodyBytes: number;
  authenticate(head: RequestHead): AuthDecision;
  isReady(): boolean;
  now(): number;
}

export type Admission =
  | { readonly kind: "reply"; readonly route: Route; readonly reply: Reply }
  | { readonly kind: "mcp"; readonly route: "mcp"; readonly authInfo: AuthInfo | undefined };

const BASE_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff" } as const;

export function problem(status: number, title: string, headers: Readonly<Record<string, string>> = {}): Reply {
  return {
    status,
    headers: { "content-type": "application/problem+json", ...BASE_HEADERS, ...headers },
    body: JSON.stringify({ status, title })
  };
}

function json(status: number, value: unknown): Reply {
  return { status, headers: { "content-type": "application/json", ...BASE_HEADERS }, body: JSON.stringify(value) };
}

export function toResponse(reply: Reply, method: string): Response {
  return new Response(method === "HEAD" ? null : reply.body, { status: reply.status, headers: reply.headers });
}

/** Query parameter names that look like credentials. Tokens never travel in URLs (they get logged). */
const CREDENTIAL_PARAM = /token|key|auth|secret|pass|session|sig/i;

interface Target {
  readonly path: string;
  readonly params: URLSearchParams;
}

/** Parses an origin-form request target. Undefined for anything else (absolute-form, `*`, garbage). */
export function parseTarget(target: string): Target | undefined {
  if (!target.startsWith("/")) return undefined;
  let url: URL;
  try {
    url = new URL(target, "http://target.invalid");
  } catch {
    return undefined;
  }
  // The raw path, before any dot-segment or percent-decoding normalisation the URL parser does.
  const end = target.search(/[?#]/);
  return { path: end === -1 ? target : target.slice(0, end), params: url.searchParams };
}

export function routeOf(path: string): Exclude<Route, "invalid"> {
  if (path === MCP_PATH) return "mcp";
  if (path === HEALTH_PATH) return "healthz";
  if (path === READY_PATH) return "readyz";
  return "other";
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Origin policy for the self-hosted entry: `null` and non-http(s) schemes are refused; loopback
 * origins on any port are allowed (local tools); anything else must have its host:port listed.
 * The header must be a bare serialised origin (no path, no userinfo), compared case-insensitively.
 */
export function originMatches(origin: string, allowedHosts: ReadonlySet<string>): boolean {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    return false;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.origin !== origin.toLowerCase()) return false;
  return LOOPBACK_HOSTNAMES.has(url.hostname) || allowedHosts.has(url.host);
}

function health(head: RequestHead, route: "healthz" | "readyz", ready: boolean): Reply {
  if (head.method !== "GET" && head.method !== "HEAD")
    return problem(405, "Method not allowed", { allow: "GET, HEAD" });
  if (route === "healthz") return json(200, { status: "ok" });
  return ready ? json(200, { status: "ready" }) : json(503, { status: "draining" });
}

/** Decides what happens to a request from its head alone. Never throws. */
export function admit(head: RequestHead, policy: AdmissionPolicy): Admission {
  const target = parseTarget(head.target);
  if (target === undefined) return { kind: "reply", route: "invalid", reply: problem(400, "Malformed request target") };
  const route = routeOf(target.path);
  const reply = (r: Reply): Admission => ({ kind: "reply", route, reply: r });
  if (route === "healthz" || route === "readyz") return reply(health(head, route, policy.isReady()));

  if (!policy.hostAllowed((head.header("host") ?? "").toLowerCase())) return reply(problem(403, "Host not allowed"));
  const origin = head.header("origin");
  if (origin !== undefined && !policy.originAllowed(origin)) return reply(problem(403, "Origin not allowed"));
  if (route !== "mcp") return reply(problem(404, "Not found"));
  if (head.method !== "POST") return reply(problem(405, "Method not allowed", { allow: "POST" }));
  if (!policy.isReady()) {
    return reply(problem(503, "Server is shutting down", { connection: "close", "retry-after": "1" }));
  }
  for (const name of target.params.keys()) {
    if (CREDENTIAL_PARAM.test(name)) return reply(problem(400, "Credentials are not accepted in the URL"));
  }
  const rate = policy.limiter.take(head.client, policy.now());
  if (!rate.ok) {
    return reply(problem(429, "Too many requests", { "retry-after": String(rate.retryAfterSeconds) }));
  }
  const length = head.header("content-length");
  if (length !== undefined && Number(length) > policy.maxBodyBytes) {
    return reply(problem(413, "Request body too large", { connection: "close" }));
  }
  const auth = policy.authenticate(head);
  if (!auth.ok) return reply(auth.reply);
  return { kind: "mcp", route, authInfo: auth.authInfo };
}

/** Options for McpHttpHandler.fetch carrying the admitted request's credential, if any. */
export function handlerOptions(authInfo: AuthInfo | undefined): McpHandlerRequestOptions {
  return authInfo === undefined ? {} : { authInfo };
}

/** MCP method / tool name headers are logged only when they look like what the spec allows. */
const SAFE_LABEL = /^[A-Za-z][A-Za-z0-9/_.-]{0,63}$/;

export function safeLabel(value: string | undefined): string | undefined {
  return value !== undefined && SAFE_LABEL.test(value) ? value : undefined;
}

/** The access-log record for one request: no headers, no query string, no body, no credentials. */
export function accessRecord(
  head: RequestHead,
  route: Route,
  status: number,
  durationMs: number
): Record<string, unknown> {
  return {
    method: safeLabel(head.method) ?? "other",
    route,
    status,
    durationMs,
    client: head.client,
    mcpMethod: safeLabel(head.header("mcp-method")),
    mcpName: safeLabel(head.header("mcp-name"))
  };
}
