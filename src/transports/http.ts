/**
 * Self-hosted Streamable HTTP transport (Node).
 *
 * - Stateless createMcpHandler: one server per request, both protocol eras (2026-07-28 and the
 *   2025 legacy handshake) from one factory. The SDK validates MCP-Protocol-Version, Mcp-Method,
 *   Mcp-Name and Content-Type.
 * - Admission (see http/admission.ts) runs on the raw request line and headers before the body is
 *   read: target, Host, Origin, exact /mcp path, method, drain state, URL credentials, per-client
 *   rate limit, Content-Length, then authentication. A malformed target answers 400, never throws.
 * - Authentication: MCP_HTTP_AUTH_TOKEN as `Authorization: Bearer <token>`, compared in constant
 *   time over SHA-256 digests. Required to listen on a non-loopback address, and in operator mode
 *   when MCP_HTTP_ALLOWED_HOSTS names a non-loopback host (a proxy in front) unless
 *   MCP_HTTP_ALLOW_UNAUTHENTICATED=1. The inbound token is never forwarded: the VRM client only
 *   ever sends the VRM token.
 * - Credential modes (ADR-009): `operator` uses the server's VRM_TOKEN; `per-request` takes the
 *   caller's token from X-VRM-Token, only on a loopback bind or behind a TLS-terminating proxy
 *   (MCP_HTTP_BEHIND_TLS=1, and then each request must arrive with X-Forwarded-Proto: https).
 * - Body limit (Content-Length check plus the SDK's streaming bound), slow-client timeouts.
 * - /healthz (liveness) and /readyz (503 while draining).
 * - Graceful drain: close() stops accepting, answers 503 to new MCP requests on kept-alive
 *   sockets, waits for in-flight requests (bounded by drainTimeoutMs) and then closes every
 *   connection. A second close() while draining closes everything at once (the CLI wires the first
 *   SIGINT/SIGTERM to close(); a second signal hits Node's default handler and exits).
 * - One JSON access-log line per request, with no headers, query, body or credentials.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import {
  HTTP_DEFAULTS,
  LIMITS,
  exposureMessage,
  hostOfEntry,
  isLoopbackHost,
  perRequestLeavesLoopback,
  publicAllowedHosts,
  unauthenticatedExposure
} from "../config.js";
import { silentLogger } from "../log.js";
import { MCP_PATH, accessRecord, admit, handlerOptions, originMatches, problem, toResponse } from "./http/admission.js";
import { credentialAuthInfo, parseTokenHeader } from "./http/credentials.js";
import { Drainer } from "./http/drain.js";
import { ClientRateLimiter } from "./http/rate-limit.js";
import type { HttpConfig } from "../config.js";
import type { Logger } from "../log.js";
import type { Admission, AdmissionPolicy, AuthDecision, Reply, RequestHead } from "./http/admission.js";
import type { HttpServerFactory } from "./http/factory.js";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { NodeIncomingMessageLike } from "@modelcontextprotocol/node";
import type { McpHttpHandler } from "@modelcontextprotocol/server";

export { MCP_PATH };
export type { HttpServerFactory } from "./http/factory.js";

const LOOPBACK_NAMES = ["localhost", "127.0.0.1", "[::1]"];
const WILDCARD_HOSTS = new Set(["0.0.0.0", "[::]"]);
/** Slow-client bounds: headers within 10 s, the whole request within 30 s. */
export const DEFAULT_TIMEOUTS = { headersMs: 10_000, requestMs: 30_000, checkIntervalMs: 5_000 } as const;

export interface HttpOptions {
  readonly logger?: Logger;
  /** Clock for the rate limiter and access-log durations (tests). */
  readonly now?: () => number;
  /** Overrides for DEFAULT_TIMEOUTS (Node server only). */
  readonly timeouts?: Partial<Record<keyof typeof DEFAULT_TIMEOUTS, number>>;
}

export interface GuardedHandler {
  /** Web-standard face: admission, then the MCP handler. */
  fetch(request: Request, info?: { readonly client?: string }): Promise<Response>;
  /** Admission only (the Node entry writes rejections itself and streams accepted requests). */
  admit(head: RequestHead): Admission;
  /** The MCP handler accepted requests go to. */
  readonly mcp: McpHttpHandler;
  /** Stops admitting MCP requests (503) and makes /readyz report draining. */
  drain(): void;
  close(): Promise<void>;
}

/**
 * Compares two secrets in time independent of their content: both sides are hashed to equal-length
 * SHA-256 digests first, so neither the position of the first difference nor the length leaks.
 */
export function constantTimeEqual(a: string, b: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(digest(a), digest(b));
}

function bracket(host: string): string {
  return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}

/** Host header values this server answers to: loopback names, the bound address, the allowlist. */
export function allowedHostSet(config: HttpConfig, port: number): Set<string> {
  const hosts = new Set([...LOOPBACK_NAMES.map((name) => `${name}:${port}`), ...config.allowedHosts]);
  const bound = bracket(config.host.toLowerCase());
  if (!WILDCARD_HOSTS.has(bound)) hosts.add(`${bound}:${port}`);
  return hosts;
}

const unauthorized = (title: string, scheme: string): Reply =>
  problem(401, title, { "www-authenticate": `${scheme} realm="vrm-mcp"` });

type HttpSettings = Required<HttpConfig>;

/** HttpConfig with HTTP_DEFAULTS filled in for fields a hand-built config left out. */
export function httpSettings(config: HttpConfig): HttpSettings {
  return { ...HTTP_DEFAULTS, ...config };
}

function authenticator(config: HttpSettings): (head: RequestHead) => AuthDecision {
  const expected = config.authToken === undefined ? undefined : `Bearer ${config.authToken}`;
  const perRequest = config.credentialMode === "per-request";
  const loopback = isLoopbackHost(config.host);
  return (head) => {
    if (expected !== undefined && !constantTimeEqual(head.header("authorization") ?? "", expected)) {
      return { ok: false, reply: unauthorized("Unauthorized", "Bearer") };
    }
    if (!perRequest) return { ok: true };
    // A loopback bind is not enough once a proxy forwards a public Host to it (WS1 C3): judge the
    // request by its Host too. Admission already refused a request without an allowed Host.
    const local = loopback && isLoopbackHost(hostOfEntry(String(head.header("host"))));
    if (!local && !head.secure) {
      return { ok: false, reply: problem(403, "Per-request VRM credentials require HTTPS") };
    }
    const credential = parseTokenHeader(head.header("x-vrm-token"));
    if (credential === undefined)
      return { ok: false, reply: unauthorized("Missing or malformed X-VRM-Token", "Token") };
    return { ok: true, authInfo: credentialAuthInfo(credential) };
  };
}

function validateStartup(config: HttpSettings, logger: Logger): void {
  const token = config.authToken;
  if (token !== undefined && (/[\s"\\]/.test(token) || token.length < LIMITS.authTokenMinLength)) {
    throw new Error(
      `MCP_HTTP_AUTH_TOKEN must be at least ${LIMITS.authTokenMinLength} characters without whitespace, " or \\`
    );
  }
  const loopback = isLoopbackHost(config.host);
  if (!loopback && token === undefined) {
    throw new Error(`refusing to listen on ${config.host} without MCP_HTTP_AUTH_TOKEN`);
  }
  if (
    config.credentialMode === "per-request" &&
    perRequestLeavesLoopback(config.host, config.allowedHosts) &&
    !config.behindTls
  ) {
    const reach = loopback ? publicAllowedHosts(config.allowedHosts).join(", ") : config.host;
    throw new Error(`refusing per-request VRM credentials on ${reach} without MCP_HTTP_BEHIND_TLS=1`);
  }
  const exposed = unauthenticatedExposure(config);
  if (exposed.length === 0) return;
  if (!config.allowUnauthenticated) throw new Error(`refusing to start: ${exposureMessage(exposed, false)}`);
  logger.warn(exposureMessage(exposed, true));
}

/** A request head over a web Request (tests, embedding in other runtimes). */
function webHead(request: Request, client: string): RequestHead {
  const url = new URL(request.url);
  return {
    method: request.method,
    target: `${url.pathname}${url.search}`,
    header: (name) => request.headers.get(name) ?? undefined,
    client,
    secure: request.headers.get("x-forwarded-proto") === "https"
  };
}

/** A request head over Node's IncomingMessage, from the raw request line. Never throws. */
function nodeHead(req: IncomingMessage): RequestHead {
  return {
    // Optional in the type, always set on requests an http.Server emits.
    method: req.method as string,
    target: req.url as string,
    // Node folds repeated headers into one string; only set-cookie (never read here) is an array.
    header: (name) => req.headers[name] as string | undefined,
    client: String(req.socket.remoteAddress),
    secure: req.headers["x-forwarded-proto"] === "https"
  };
}

/** The admission guard in front of the MCP handler, as a web-standard fetch function. */
export function createGuardedHandler(
  factory: HttpServerFactory,
  httpConfig: HttpConfig,
  port: number,
  options: HttpOptions = {}
): GuardedHandler {
  const config = httpSettings(httpConfig);
  const logger = options.logger ?? silentLogger;
  const maxBodyBytes = config.maxBodyBytes;
  // legacy defaults to "stateless": 2025-era clients are served one fresh instance per request.
  const mcp = createMcpHandler(factory, {
    maxRequestBodySize: maxBodyBytes,
    onerror: (error) => {
      logger.warn("mcp handler error", { error });
    }
  });
  const hosts = allowedHostSet(config, port);
  let ready = true;
  const policy: AdmissionPolicy = {
    hostAllowed: (host) => hosts.has(host),
    originAllowed: (origin) => originMatches(origin, hosts),
    limiter: new ClientRateLimiter(config.rateLimitPerMinute),
    maxBodyBytes,
    authenticate: authenticator(config),
    isReady: () => ready,
    now: options.now ?? Date.now
  };
  return {
    admit: (head) => admit(head, policy),
    fetch: async (request, info = {}) => {
      const decision = admit(webHead(request, info.client ?? "local"), policy);
      if (decision.kind === "reply") return toResponse(decision.reply, request.method);
      return mcp.fetch(request, handlerOptions(decision.authInfo));
    },
    mcp,
    drain: () => {
      ready = false;
    },
    close: () => mcp.close()
  };
}

export interface HttpHandle {
  readonly url: string;
  /** Graceful drain; a second call while draining closes every connection at once. */
  close(): Promise<void>;
}

/** Node itself drops the body of a response to HEAD. */
function writeReply(res: ServerResponse, reply: Reply): void {
  res.writeHead(reply.status, { ...reply.headers, "content-length": String(Buffer.byteLength(reply.body)) });
  res.end(reply.body);
}

/** Validates the configuration, then listens on config.host:config.port (0 picks a free port). */
export async function startHttp(
  factory: HttpServerFactory,
  httpConfig: HttpConfig,
  options: HttpOptions = {}
): Promise<HttpHandle> {
  const config = httpSettings(httpConfig);
  const logger = options.logger ?? silentLogger;
  validateStartup(config, logger);
  const now = options.now ?? Date.now;
  const timeouts = { ...DEFAULT_TIMEOUTS, ...options.timeouts };
  const server = createServer({
    headersTimeout: timeouts.headersMs,
    requestTimeout: timeouts.requestMs,
    connectionsCheckingInterval: timeouts.checkIntervalMs
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, resolve);
  });
  const port = (server.address() as { port: number }).port;
  const guard = createGuardedHandler(factory, config, port, options);
  const node = toNodeHandler(guard.mcp, {
    maxRequestBodySize: config.maxBodyBytes,
    onerror: (error) => {
      logger.error("http adapter error", { error });
    }
  });

  const drainer = new Drainer({
    server,
    timeoutMs: config.drainTimeoutMs,
    onDrain: () => {
      guard.drain();
    },
    onClosed: () => guard.close()
  });
  server.on("request", (req: IncomingMessage, res: ServerResponse) => {
    const started = now();
    const head = nodeHead(req);
    const decision = guard.admit(head);
    drainer.requestStarted();
    res.on("close", () => {
      drainer.requestFinished();
      logger.info("http request", accessRecord(head, decision.route, res.statusCode, now() - started));
    });
    if (decision.kind === "reply") {
      writeReply(res, decision.reply);
      return;
    }
    const message = req as unknown as NodeIncomingMessageLike;
    // toNodeHandler forwards req.auth only when it is defined.
    if (decision.authInfo !== undefined) message.auth = decision.authInfo;
    void node(message, res);
  });

  return {
    url: `http://${bracket(config.host)}:${port}${MCP_PATH}`,
    close: () => drainer.close()
  };
}
