/**
 * Hosted header-auth edition: a stateless Cloudflare Worker serving the same tools as the npm
 * package, for MCP clients that can only add a remote URL with a static header.
 *
 * - Each caller sends their own VRM access token as `Authorization: Token <vrm>`,
 *   `Authorization: Bearer <vrm>` or `x-api-key: <vrm>`. The VRM core forwards it to VRM as
 *   X-Authorization. A token in the query string is refused, never read.
 * - Bindings are read once per isolate; a configuration error answers 503 and is retried on the
 *   next request.
 * - Nothing is stored: no KV, no Durable Objects, no logs of credentials. Per-isolate memory holds
 *   only the rate-limit buckets and the core's per-token cache, keyed by token hash (TTL up to
 *   30 min, stale copies kept up to 6 h for stale-on-error and removed at the next cache use).
 * - Admission is the same code as the Node entry (src/transports/http/admission.ts) with Host and
 *   Origin pinned to MCP_PUBLIC_HOSTNAME, a per-client rate limit keyed by CF-Connecting-IP, and
 *   plain-HTTP requests refused.
 *
 * Runtime-agnostic: Web APIs only; wrangler.toml sets no nodejs_compat flag.
 */
import { createMcpHandler } from "@modelcontextprotocol/server";
import { HTTP_DEFAULTS } from "../config.js";
import { createLogger } from "../log.js";
import { accessRecord, admit, handlerOptions, problem, toResponse } from "../transports/http/admission.js";
import { credentialAuthInfo, parseAuthorizationHeader, parseTokenHeader } from "../transports/http/credentials.js";
import { createHttpServerFactory } from "../transports/http/factory.js";
import { ClientRateLimiter } from "../transports/http/rate-limit.js";
import { createVrmRuntime } from "../vrm/http.js";
import { parseWorkerConfig } from "./config.js";
import type { Logger } from "../log.js";
import type { AdmissionPolicy, AuthDecision, RequestHead } from "../transports/http/admission.js";
import type { TestOnlyOptions } from "../vrm/http.js";
import type { McpHttpHandler } from "@modelcontextprotocol/server";

export type WorkerEnv = Readonly<Record<string, unknown>>;

export interface WorkerOptions {
  /** Test seams for the VRM core (fake fetch, clock). Never set in production. */
  readonly testOnly?: TestOnlyOptions;
  readonly now?: () => number;
  /** Log sink; defaults to console.error (Workers Logs). */
  readonly sink?: (line: string) => void;
}

export interface WorkerHandler {
  fetch(request: Request, env: WorkerEnv): Promise<Response>;
}

interface Instance {
  readonly logger: Logger;
  readonly policy: AdmissionPolicy;
  readonly mcp: McpHttpHandler;
}

/** Credentials from Authorization (Token|Bearer) or x-api-key; exactly one of them. */
export function authenticateHosted(head: RequestHead): AuthDecision {
  if (!head.secure) return { ok: false, reply: problem(403, "HTTPS required") };
  const authorization = head.header("authorization");
  const apiKey = head.header("x-api-key");
  if (authorization !== undefined && apiKey !== undefined) {
    return { ok: false, reply: problem(400, "Send the VRM token in one header only") };
  }
  const credential = apiKey === undefined ? parseAuthorizationHeader(authorization) : parseTokenHeader(apiKey);
  if (credential === undefined) {
    return {
      ok: false,
      reply: problem(401, "Missing or malformed VRM token", { "www-authenticate": 'Token realm="vrm-mcp"' })
    };
  }
  return { ok: true, authInfo: credentialAuthInfo(credential) };
}

function webHead(request: Request): RequestHead {
  const url = new URL(request.url);
  return {
    method: request.method,
    target: `${url.pathname}${url.search}`,
    header: (name) => request.headers.get(name) ?? undefined,
    client: request.headers.get("cf-connecting-ip") ?? "unknown",
    secure: url.protocol === "https:"
  };
}

function build(env: WorkerEnv, options: WorkerOptions, now: () => number): Instance {
  const { config, hostname, allowedOrigins } = parseWorkerConfig(env);
  const http = { ...HTTP_DEFAULTS, ...config.http };
  const logger = createLogger({
    level: config.logLevel,
    ...(options.sink === undefined ? {} : { sink: options.sink })
  });
  const factory = createHttpServerFactory({
    config,
    logger,
    runtime: createVrmRuntime(),
    ...(options.testOnly === undefined ? {} : { testOnly: options.testOnly })
  });
  const mcp = createMcpHandler(factory, {
    legacy: "stateless",
    maxRequestBodySize: http.maxBodyBytes,
    onerror: (error) => {
      logger.warn("mcp handler error", { error });
    }
  });
  const policy: AdmissionPolicy = {
    hostAllowed: (host) => host === hostname || host === `${hostname}:443`,
    originAllowed: (origin) => allowedOrigins.has(origin.toLowerCase()),
    limiter: new ClientRateLimiter(http.rateLimitPerMinute),
    maxBodyBytes: http.maxBodyBytes,
    authenticate: authenticateHosted,
    isReady: () => true,
    now
  };
  return { logger, policy, mcp };
}

export function createWorker(options: WorkerOptions = {}): WorkerHandler {
  let instance: Instance | undefined;
  const now = options.now ?? Date.now;
  return {
    fetch: async (request, env) => {
      // Bindings only change with a new deployment, which starts new isolates: build once.
      if (instance === undefined) {
        try {
          instance = build(env, options, now);
        } catch (error) {
          createLogger({ level: "error", ...(options.sink === undefined ? {} : { sink: options.sink }) }).error(
            "worker configuration invalid",
            { error }
          );
          return toResponse(problem(503, "Server is misconfigured"), request.method);
        }
      }
      const started = now();
      const head = webHead(request);
      const decision = admit(head, instance.policy);
      const response =
        decision.kind === "reply"
          ? toResponse(decision.reply, request.method)
          : await instance.mcp.fetch(request, handlerOptions(decision.authInfo));
      instance.logger.info("http request", accessRecord(head, decision.route, response.status, now() - started));
      return response;
    }
  };
}

export default createWorker();
