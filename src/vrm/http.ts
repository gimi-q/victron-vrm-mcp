/**
 * The VRM request core. Every call to VRM goes through VrmHttp.request().
 *
 * Guarantees
 * - Hosts are pinned to the official VRM v2 and Reports API origins. Only the explicit `testOnly`
 *   constructor option can point them elsewhere; no environment variable can.
 * - Paths come from the route allowlist (routes.ts) with validated, encoded parameters.
 * - One timeout per attempt, redirects included; per-token rate limiter (200 burst, 1 per 330 ms;
 *   redirect hops take a slot too); circuit breaker per host, route class and token, counting one
 *   outcome per logical request; bounded retries with full jitter for GET only (429, 5xx,
 *   network); 429 Retry-After in seconds or HTTP-date; response size cap; redirects followed only
 *   within the same origin, so the token never travels to another host.
 * - Per-token TTL cache with singleflight and stale-on-error (stale results carry their asOf).
 * - Every failure is a VrmError with a code from the taxonomy in errors.ts.
 * - The token is never logged and never part of any result.
 * - Write routes (ADR-012) are refused by request(); executeWrite() sends them, only for a site in
 *   writeSites, never cached, never retried, and drops this credential's cached reads of the site
 *   afterwards whatever the outcome.
 * - Demo mode logs in with GET /auth/loginAsDemo internally; the demo token stays inside this
 *   module and is registered with the logger as a secret.
 *
 * Runtime-agnostic: Web fetch, AbortSignal, TextDecoder and crypto.subtle only (no Node imports),
 * so a Workers edition can reuse it.
 */
import type * as z from "zod";
import { replaceSecrets, silentLogger } from "../log.js";
import { MAX_WHY_LENGTH, mapStringsDeep, sanitizeRedacted } from "../sanitize.js";
import { CircuitBreaker, DEFAULT_BREAKER } from "./breaker.js";
import { DEFAULT_CACHE, TtlCache } from "./cache.js";
import { systemClock } from "./clock.js";
import { VrmError, isVrmError } from "./errors.js";
import { sha256Hex } from "./hash.js";
import { FALLBACK_BLOCK_MS, TokenBucket, VRM_BUCKET } from "./limiter.js";
import { lruEntry } from "./lru.js";
import { DEFAULT_RETRY, backoffMs, parseRetryAfter } from "./retry.js";
import { ROUTES, buildPath, buildQuery } from "./routes.js";
import { enforceSitePolicy, filterSites } from "./sites.js";
import type { Logger } from "../log.js";
import type { BreakerOptions } from "./breaker.js";
import type { CacheOptions } from "./cache.js";
import type { Clock } from "./clock.js";
import type { BucketOptions } from "./limiter.js";
import type { RetryPolicy } from "./retry.js";
import type { Host, PathParams, QueryInit, RouteDef, RouteId, WriteRouteId } from "./routes.js";

export const PINNED_BASE_URLS: Readonly<Record<Host, string>> = {
  api: "https://vrmapi.victronenergy.com/v2",
  reports: "https://vrm-reports-api.victronenergy.com"
};

export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** Demo session tokens kept as logger secrets: the current one and the one it replaced. */
const DEMO_SECRETS_KEPT = 2;
/** Retry-After told to a caller refused because the per-credential tables are full. */
const TABLE_FULL_RETRY_S = 60;

export type AuthConfig =
  | { readonly kind: "token"; readonly token: string; readonly tokenKind: "Token" | "Bearer" }
  | { readonly kind: "demo" }
  | { readonly kind: "none" };

export type ResponseType = "json" | "text" | "binary";

export interface VrmRequest {
  readonly route: RouteId;
  readonly params?: PathParams;
  readonly query?: QueryInit;
  /** JSON body, POST routes only. */
  readonly body?: unknown;
  readonly signal?: AbortSignal | undefined;
  /** Overrides the route's cache TTL (ms); 0 disables caching for this call. */
  readonly ttlMs?: number;
  readonly responseType?: ResponseType;
  readonly maxResponseBytes?: number;
}

export interface VrmResponse<T = unknown> {
  readonly route: RouteId;
  readonly status: number;
  readonly contentType: string;
  readonly data: T;
  /** When the data was fetched from VRM (epoch ms). */
  readonly asOf: number;
  /** Served from the cache without a request. */
  readonly cached: boolean;
  /** Served from an expired cache entry because VRM failed. */
  readonly stale: boolean;
  /** Size of the response body as received, in bytes (used for the cache byte budget). */
  readonly bytes: number;
}

/** What tools and endpoint modules depend on. VrmHttp implements it; tests can fake it. */
export interface VrmClient {
  readonly demo: boolean;
  request<T = unknown>(request: VrmRequest): Promise<VrmResponse<T>>;
  getJson<S extends z.ZodType>(request: VrmRequest, schema: S): Promise<VrmResponse<z.output<S>>>;
}

/** One state-changing request. Only the write gate builds these (src/write/gate.ts). */
export interface WriteRequest {
  readonly route: WriteRouteId;
  readonly idSite: number;
  /** JSON body. */
  readonly body?: unknown;
  readonly signal?: AbortSignal | undefined;
}

/** Sends write routes. Not part of VrmClient: tool handlers never receive it (ADR-012). */
export interface VrmWriter {
  executeWrite(request: WriteRequest): Promise<VrmResponse>;
}

/**
 * State shared by every VrmHttp in a process: limiters and cache (per token), breakers (per host,
 * route class and token), the demo token. The stateless HTTP transport builds a server per
 * request, so this must outlive any single client. Limiters and breakers are bounded LRU tables
 * (lru.ts) that never drop a blocked limiter or an open breaker.
 */
export interface VrmRuntime {
  readonly limiters: Map<string, TokenBucket>;
  readonly breakers: Map<string, CircuitBreaker>;
  readonly breaker: BreakerOptions;
  readonly cache: TtlCache<VrmResponse>;
  readonly demo: {
    token: string | undefined;
    pending: Promise<string> | undefined;
    /** Demo tokens registered with the logger, oldest first (at most DEMO_SECRETS_KEPT). */
    readonly issued: string[];
  };
  readonly bucket: BucketOptions;
  /**
   * Bumped when a write starts and ends. A read that was in flight across a write may carry the
   * state from before it, so its response is not cached (it is still returned to its caller).
   */
  readonly writes: { generation: number };
}

export interface RuntimeOptions {
  readonly bucket?: BucketOptions;
  readonly breaker?: BreakerOptions;
  readonly cache?: CacheOptions;
}

export function createVrmRuntime(options: RuntimeOptions = {}): VrmRuntime {
  return {
    limiters: new Map(),
    breakers: new Map(),
    breaker: options.breaker ?? DEFAULT_BREAKER,
    cache: new TtlCache(options.cache ?? DEFAULT_CACHE),
    demo: { token: undefined, pending: undefined, issued: [] },
    bucket: options.bucket ?? VRM_BUCKET,
    writes: { generation: 0 }
  };
}

/**
 * Routes whose requests are slow by nature (long stats ranges, file exports). Their timeouts and
 * failures open their own breaker, so one slow export never fails fast every other tool.
 */
const HEAVY_ROUTES: ReadonlySet<RouteId> = new Set<RouteId>([
  "installations.stats",
  "installations.overallStats",
  "installations.gpsDownload"
]);

export type RouteClass = "heavy" | "standard";

/** The breaker class of a route: every Reports API route and HEAVY_ROUTES are heavy. */
export function routeClass(routeId: RouteId, def: RouteDef): RouteClass {
  return def.host === "reports" || HEAVY_ROUTES.has(routeId) ? "heavy" : "standard";
}

/**
 * The breaker key: host, route class and credential key (a hash of the token, or "demo"). One
 * tenant's failures, or one slow export, never pause another tenant or the light routes.
 */
export function breakerKey(def: RouteDef, routeId: RouteId, credentialKey: string): string {
  return `${def.host} ${routeClass(routeId, def)} ${credentialKey}`;
}

/**
 * Refusal when a per-credential table is at its hard cap (lru.ts): too many other tokens are
 * rate limited or failing right now. Existing tokens are unaffected; this one may retry later.
 */
function tableFull(): VrmError {
  return new VrmError("rate_limited", {
    why: "this server is tracking too many rate-limited or failing VRM tokens to take on another one",
    retryAfterSeconds: TABLE_FULL_RETRY_S,
    vrmErrorCode: "local_rate_limit"
  });
}

/** Errors that count against a breaker: the host or the network failed, not the request. */
const BREAKER_FAILURES: ReadonlySet<string> = new Set(["upstream_unavailable", "timeout", "network"]);

/**
 * True when VRM's answer shows it accepted the credential: an HTTP 4xx other than 401 and 403
 * (a 429 included). A 5xx, a network failure or a local refusal says nothing about the token.
 */
function vrmAccepted(error: unknown): boolean {
  const status = isVrmError(error) ? (error.httpStatus ?? 0) : 0;
  return status >= 400 && status < 500 && status !== 401 && status !== 403;
}

/** Test-only seams. Production code never sets these. */
export interface TestOnlyOptions {
  readonly fetch?: typeof fetch;
  readonly baseUrls?: Partial<Record<Host, string>>;
  readonly clock?: Clock;
  readonly random?: () => number;
}

export interface VrmHttpOptions {
  readonly auth: AuthConfig;
  readonly timeoutMs: number;
  readonly cache: boolean;
  readonly allowedSites?: readonly number[] | undefined;
  /** Sites executeWrite may change (VRM_WRITE_SITES). Unset: every write is refused. */
  readonly writeSites?: readonly number[] | undefined;
  readonly logger?: Logger;
  readonly runtime?: VrmRuntime;
  readonly maxResponseBytes?: number;
  readonly retry?: RetryPolicy;
  readonly testOnly?: TestOnlyOptions;
}

interface Credentials {
  readonly header: string | undefined;
  readonly key: string;
}

interface Attempt {
  readonly routeId: RouteId;
  readonly def: RouteDef;
  readonly url: string;
  readonly credentials: Credentials;
  readonly body: string | undefined;
  readonly responseType: ResponseType;
  readonly maxBytes: number;
  readonly signal: AbortSignal | undefined;
  /**
   * Writes only: the caller's signal, honoured while waiting for a limiter slot and detached once
   * the request goes to fetch (a write half-sent cannot be taken back).
   */
  readonly slotSignal?: AbortSignal | undefined;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Pulls VRM's own error wording out of a JSON error body (`errors`, `message`, `error`). */
function vrmMessage(text: string, secrets: readonly string[]): string | undefined {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (body === null || typeof body !== "object") return undefined;
  const record = body as Record<string, unknown>;
  const parts: string[] = [];
  for (const field of ["errors", "message", "error"]) {
    const value = record[field];
    if (typeof value === "string" && value !== "") parts.push(value);
    if (Array.isArray(value)) parts.push(...value.filter((item): item is string => typeof item === "string"));
  }
  // VRM's wording is copied into the error the model reads, so a body that echoes the credentials
  // must not pass them on. The registry redacts every result too; doing it here, before the cut to
  // MAX_WHY_LENGTH, also catches a secret that the cut would split (sanitizeRedacted strips,
  // redacts, then cuts).
  return parts.length === 0
    ? undefined
    : sanitizeRedacted(parts.join("; "), (text) => replaceSecrets(text, secrets), { maxLength: MAX_WHY_LENGTH });
}

function vrmErrorCode(body: Record<string, unknown>): string | undefined {
  return typeof body.error_code === "string" ? body.error_code : undefined;
}

/** Races a promise against an abort signal without cancelling the shared work behind it. */
function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise;
  if (signal.aborted) {
    // Nobody else may be waiting on the shared work; observe its outcome so a later failure is
    // not an unhandled rejection.
    promise.catch(() => undefined);
    return Promise.reject(signal.reason as Error);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason as Error);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise
      .finally(() => {
        signal.removeEventListener("abort", onAbort);
      })
      .then(resolve, reject);
  });
}

export class VrmHttp implements VrmClient, VrmWriter {
  readonly demo: boolean;
  private readonly auth: AuthConfig;
  private readonly timeoutMs: number;
  private readonly cacheEnabled: boolean;
  private readonly allowedSites: ReadonlySet<number> | undefined;
  private readonly writeSites: ReadonlySet<number>;
  private readonly logger: Logger;
  private readonly runtime: VrmRuntime;
  private readonly maxResponseBytes: number;
  private readonly retry: RetryPolicy;
  private readonly fetchImpl: typeof fetch;
  private readonly baseUrls: Readonly<Record<Host, string>>;
  private readonly clock: Clock;
  private readonly random: () => number;
  private tokenKey: Promise<string> | undefined;

  constructor(options: VrmHttpOptions) {
    this.auth = options.auth;
    this.demo = options.auth.kind === "demo";
    this.timeoutMs = options.timeoutMs;
    this.cacheEnabled = options.cache;
    this.allowedSites = options.allowedSites === undefined ? undefined : new Set(options.allowedSites);
    this.writeSites = new Set(options.writeSites ?? []);
    this.logger = options.logger ?? silentLogger;
    this.runtime = options.runtime ?? createVrmRuntime();
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    this.retry = options.retry ?? DEFAULT_RETRY;
    this.fetchImpl = options.testOnly?.fetch ?? ((input, init) => fetch(input, init));
    this.baseUrls = { ...PINNED_BASE_URLS, ...options.testOnly?.baseUrls };
    this.clock = options.testOnly?.clock ?? systemClock;
    this.random = options.testOnly?.random ?? Math.random;
    if (options.auth.kind === "token") this.logger.addSecret(options.auth.token);
  }

  async getJson<S extends z.ZodType>(request: VrmRequest, schema: S): Promise<VrmResponse<z.output<S>>> {
    const response = await this.request(request);
    const parsed = schema.safeParse(response.data);
    if (!parsed.success) {
      // zod reports at least one issue whenever parsing fails.
      const issue = parsed.error.issues[0] as z.core.$ZodIssue;
      // Path keys come from the response body: sanitise and cap them like VRM's own wording.
      const where = issue.path.length === 0 ? "(root)" : issue.path.join(".");
      throw new VrmError("invalid_response", {
        why: sanitizeRedacted(
          `unexpected response shape at ${where}: ${issue.message}`,
          (text) => replaceSecrets(text, this.secrets()),
          { maxLength: MAX_WHY_LENGTH }
        ),
        route: request.route
      });
    }
    return { ...response, data: parsed.data };
  }

  async request<T = unknown>(request: VrmRequest): Promise<VrmResponse<T>> {
    const routeId = request.route;
    const def: RouteDef = ROUTES[routeId];
    if (def.internal === true) {
      throw new VrmError("bad_request", { what: `Route ${routeId} is internal`, route: routeId });
    }
    if (def.write === true) {
      throw new VrmError("bad_request", {
        what: `Route ${routeId} changes state`,
        why: "write routes are only sent by the approval gate",
        route: routeId
      });
    }
    const url = this.buildUrl(routeId, def, request);
    let response: VrmResponse<T>;
    try {
      response = await this.authorisedRequest<T>(routeId, def, url, request);
    } catch (error) {
      if (!this.demo || !isVrmError(error) || error.code !== "auth") throw error;
      // The demo JWT expired: log in again once. once() already dropped the token that failed,
      // unless a concurrent caller had replaced it; then this retry simply uses the newer one.
      response = await this.authorisedRequest<T>(routeId, def, url, request);
    }
    if (this.allowedSites === undefined || def.sites.results !== "filter") return response;
    // Multi-site routes: drop every record for a site outside VRM_ALLOWED_SITES. The cache keeps
    // the unfiltered body, so each client applies its own allowlist.
    return { ...response, data: filterSites(response.data, this.allowedSites, def.sites.records) as T };
  }

  /**
   * Sends one write route for a site in writeSites. No cache, no singleflight, no retry and no
   * demo re-login: a write is never repeated. Cached reads of the site are dropped afterwards,
   * success or failure, because a failed write may still have been applied.
   */
  async executeWrite(request: WriteRequest): Promise<VrmResponse> {
    const routeId = request.route;
    const def: RouteDef = ROUTES[routeId];
    if (def.write !== true) {
      throw new VrmError("bad_request", { what: `Route ${routeId} is not a write route`, route: routeId });
    }
    if (this.demo || !this.writeSites.has(request.idSite)) {
      throw new VrmError("site_not_allowed", {
        what: "This site is not in VRM_WRITE_SITES",
        why: this.demo ? "the demo account is never written to" : `site ${request.idSite} may not be changed`,
        route: routeId,
        hint: "The operator lists the sites this server may change in VRM_WRITE_SITES."
      });
    }
    const url = this.buildUrl(routeId, def, { route: routeId, params: { idSite: request.idSite }, body: request.body });
    this.runtime.writes.generation += 1;
    try {
      return await this.authorisedRequest(routeId, def, url, {
        route: routeId,
        body: request.body,
        signal: request.signal ?? new AbortController().signal
      });
    } finally {
      this.runtime.writes.generation += 1;
      await this.invalidateSite(request.idSite);
    }
  }

  /** Drops this credential's cached reads that name the site, and every user-level list. */
  async invalidateSite(idSite: number): Promise<number> {
    const prefix = `${(await this.credentials()).key} `;
    const base = this.baseUrls.api;
    return this.runtime.cache.deleteWhere((key) => {
      if (!key.startsWith(prefix)) return false;
      const url = new URL(key.slice(key.indexOf(" ", prefix.length) + 1));
      return (
        url.href.startsWith(`${base}/installations/${idSite}/`) ||
        url.href.startsWith(`${base}/users/`) ||
        url.searchParams.getAll("idSite").includes(String(idSite))
      );
    });
  }

  /** Every credential this client may send: the configured token and the demo session token. */
  private secrets(): string[] {
    const secrets = this.auth.kind === "token" ? [this.auth.token] : [];
    const demo = this.runtime.demo.token;
    return demo === undefined ? secrets : [...secrets, demo];
  }

  /** Requests that can be sent right now for this token without waiting (for `doctor`). */
  async rateHeadroom(): Promise<number> {
    const key = this.auth.kind === "none" ? "anonymous" : (await this.credentials()).key;
    return this.limiter(key).headroom(this.clock.now());
  }

  private buildUrl(routeId: RouteId, def: RouteDef, request: VrmRequest): string {
    const path = buildPath(routeId, request.params);
    enforceSitePolicy({
      route: routeId,
      policy: def.sites,
      pathSite: request.params?.idSite,
      query: request.query,
      body: request.body,
      allowed: this.allowedSites
    });
    const query = buildQuery(request.query);
    return `${this.baseUrls[def.host]}${path}${query === "" ? "" : `?${query}`}`;
  }

  private async authorisedRequest<T>(
    routeId: RouteId,
    def: RouteDef,
    url: string,
    request: VrmRequest
  ): Promise<VrmResponse<T>> {
    const credentials = await this.credentials(request.signal);
    const ttl = request.ttlMs ?? def.ttlMs;
    const cacheable = this.cacheEnabled && def.method === "GET" && ttl > 0;
    const key = `${credentials.key} ${def.method} ${url}`;
    const cache = this.runtime.cache;
    if (cacheable) {
      const hit = cache.fresh(key, this.clock.now());
      if (hit !== undefined) return { ...(hit.value as VrmResponse<T>), asOf: hit.asOf, cached: true, stale: false };
    }
    const attempt: Attempt = {
      routeId,
      def,
      url,
      credentials,
      body: request.body === undefined ? undefined : JSON.stringify(request.body),
      responseType: request.responseType ?? "json",
      maxBytes: request.maxResponseBytes ?? this.maxResponseBytes,
      // Shared (singleflight) GETs run without the caller's signal so one caller cancelling does
      // not fail the others; the caller still stops waiting via raceAbort below.
      signal: def.method === "GET" || def.write === true ? undefined : request.signal,
      ...(def.write === true ? { slotSignal: request.signal } : {})
    };
    const generation = this.runtime.writes.generation;
    const run = async (): Promise<VrmResponse> => {
      // The back-off between retries belongs to the shared run, like the request itself: it must
      // not end when the first caller cancels (attempt.signal is undefined for shared GETs).
      const response = await this.withRetries(attempt, attempt.signal);
      if (cacheable && this.runtime.writes.generation === generation) {
        cache.set(key, response, response.asOf, ttl, response.bytes);
      }
      return response;
    };
    try {
      // An explicit ttlMs of 0 asks for VRM as it is now, so it never joins a request already in flight.
      // The write generation is part of the key: a read started after a write never joins one from before it.
      const shared =
        def.method === "GET" && request.ttlMs !== 0 ? cache.singleflight(`${key} #${generation}`, run) : run();
      return (await raceAbort(shared, def.write === true ? undefined : request.signal)) as VrmResponse<T>;
    } catch (error) {
      const stale = cacheable && isVrmError(error) && error.retryable ? cache.stale(key, this.clock.now()) : undefined;
      if (stale === undefined) throw error;
      this.logger.warn("serving stale VRM data after an upstream error", {
        route: routeId,
        code: (error as VrmError).code,
        asOf: new Date(stale.asOf).toISOString()
      });
      return { ...(stale.value as VrmResponse<T>), asOf: stale.asOf, cached: true, stale: true };
    }
  }

  private async credentials(signal?: AbortSignal): Promise<Credentials> {
    switch (this.auth.kind) {
      case "none":
        throw new VrmError("auth", {
          what: "VRM_TOKEN is not set",
          why: "this server has no VRM access token configured",
          hint: "Set VRM_TOKEN to a VRM access token (VRM portal > Preferences > Integrations > Access tokens), or restart with --demo (VRM_DEMO=1) to use the public demo account."
        });
      case "token": {
        const { token, tokenKind } = this.auth;
        this.tokenKey ??= sha256Hex(`${tokenKind} ${token}`);
        return { header: `${tokenKind} ${token}`, key: await this.tokenKey };
      }
      case "demo":
        return { header: `Bearer ${await this.demoToken(signal)}`, key: "demo" };
    }
  }

  private demoToken(signal: AbortSignal | undefined): Promise<string> {
    const demo = this.runtime.demo;
    if (demo.token !== undefined) return Promise.resolve(demo.token);
    demo.pending ??= this.loginAsDemo().finally(() => {
      demo.pending = undefined;
    });
    return raceAbort(demo.pending, signal);
  }

  private async loginAsDemo(): Promise<string> {
    const def: RouteDef = ROUTES["auth.loginAsDemo"];
    const response = await this.withRetries(
      {
        routeId: "auth.loginAsDemo",
        def,
        url: `${this.baseUrls.api}${def.path}`,
        credentials: { header: undefined, key: "demo" },
        body: undefined,
        responseType: "json",
        maxBytes: this.maxResponseBytes,
        signal: undefined
      },
      undefined
    );
    const token = (response.data as { token?: unknown }).token;
    if (typeof token !== "string" || token === "") {
      throw new VrmError("invalid_response", { why: "demo login returned no token", route: "auth.loginAsDemo" });
    }
    this.rememberDemoSecret(token);
    this.runtime.demo.token = token;
    this.logger.info("logged in to the VRM demo account");
    return token;
  }

  /**
   * Registers a new demo token with the logger and forgets the one before the previous, so a
   * long-running demo server does not grow its secret list by one JWT per login. The previous
   * token stays: a log line about a request that used it may still be on its way.
   */
  private rememberDemoSecret(token: string): void {
    const issued = this.runtime.demo.issued;
    this.logger.addSecret(token);
    issued.push(token);
    for (const old of issued.splice(0, Math.max(0, issued.length - DEMO_SECRETS_KEPT))) {
      this.logger.removeSecret(old);
    }
  }

  /** Drops the demo token after a 401, but only if it is still the one that was rejected. */
  private forgetDemoToken(credentials: Credentials): void {
    const demo = this.runtime.demo;
    if (demo.token !== undefined && credentials.header === `Bearer ${demo.token}`) demo.token = undefined;
  }

  private limiter(key: string): TokenBucket {
    return lruEntry(
      this.runtime.limiters,
      key,
      () => new TokenBucket(this.runtime.bucket, this.clock.now()),
      (bucket) => bucket.evictable(this.clock.now()),
      tableFull
    );
  }

  private breaker(attempt: Attempt): CircuitBreaker {
    return lruEntry(
      this.runtime.breakers,
      breakerKey(attempt.def, attempt.routeId, attempt.credentials.key),
      () => new CircuitBreaker(this.runtime.breaker),
      (breaker) => breaker.evictable(this.clock.now()),
      tableFull
    );
  }

  /**
   * One logical request: the breaker is asked once and told the outcome once, however many
   * retries it took, so a single failing call cannot open the breaker for everyone on its own.
   */
  private async withRetries(attempt: Attempt, callerSignal: AbortSignal | undefined): Promise<VrmResponse> {
    const bucket = this.limiter(attempt.credentials.key);
    const breaker = this.breaker(attempt);
    // Limiter and breaker state pins its table entry only for a credential VRM has accepted.
    const accept = () => {
      bucket.accept();
      breaker.accept();
    };
    if (bucket.accepted) breaker.accept();
    const decision = breaker.request(this.clock.now());
    if (!decision.allowed) {
      throw new VrmError("upstream_unavailable", {
        why: "too many consecutive VRM failures; pausing requests (circuit breaker open)",
        retryAfterSeconds: Math.ceil(decision.retryAfterMs / 1000),
        vrmErrorCode: "circuit_open",
        route: attempt.routeId
      });
    }
    try {
      const response = await this.retryLoop(attempt, callerSignal);
      accept();
      breaker.success();
      return response;
    } catch (error) {
      if (vrmAccepted(error)) accept();
      if (isVrmError(error) && BREAKER_FAILURES.has(error.code)) breaker.failure(this.clock.now());
      else breaker.neutral();
      throw error;
    }
  }

  private async retryLoop(attempt: Attempt, callerSignal: AbortSignal | undefined): Promise<VrmResponse> {
    for (let index = 0; ; index++) {
      try {
        return await this.once(attempt);
      } catch (error) {
        const delay = this.retryDelay(error, attempt.def, index);
        if (delay === undefined) throw error;
        this.logger.warn("retrying VRM request", {
          route: attempt.routeId,
          code: (error as VrmError).code,
          attempt: index + 1,
          delayMs: delay
        });
        await this.clock.sleep(delay, callerSignal);
      }
    }
  }

  /** The back-off before the next try, or undefined when the error must be returned. */
  private retryDelay(error: unknown, def: RouteDef, index: number): number | undefined {
    if (!isVrmError(error) || !error.retryable || def.method !== "GET" || index >= this.retry.maxRetries) {
      return undefined;
    }
    if (error.vrmErrorCode === "local_rate_limit") return undefined;
    const jitter = backoffMs(index, this.retry, this.random);
    if (error.code !== "rate_limited") return jitter;
    const retryAfterMs = (error.retryAfterSeconds ?? 0) * 1000;
    return retryAfterMs > this.retry.maxRetryAfterMs ? undefined : Math.max(jitter, retryAfterMs);
  }

  /** One attempt: a limiter slot, then the request and its redirects under one deadline. */
  private async once(attempt: Attempt): Promise<VrmResponse> {
    try {
      await this.waitForSlot(attempt);
      return await this.send(attempt, attempt.url, 0, AbortSignal.timeout(this.timeoutMs));
    } catch (error) {
      if (isVrmError(error) && error.code === "auth" && this.demo) this.forgetDemoToken(attempt.credentials);
      // Only VRM's own 429 blocks the bucket; a local refusal must not extend or create a block.
      // Without Retry-After a short fallback block still drains the bucket and paces the queue.
      if (isVrmError(error) && error.code === "rate_limited" && error.vrmErrorCode !== "local_rate_limit") {
        const now = this.clock.now();
        const blockMs = error.retryAfterSeconds === undefined ? FALLBACK_BLOCK_MS : error.retryAfterSeconds * 1000;
        this.limiter(attempt.credentials.key).block(now + blockMs, now);
      }
      throw error;
    }
  }

  /**
   * Reserves a limiter slot and waits for it. A caller that was already waiting when a 429
   * blocked the bucket takes a new place in the paced queue instead of firing as the block ends.
   */
  private async waitForSlot(attempt: Attempt): Promise<void> {
    if (attempt.slotSignal !== undefined) return this.waitForWriteSlot(attempt, attempt.slotSignal);
    const bucket = this.limiter(attempt.credentials.key);
    let wait = this.reserveSlot(attempt, bucket);
    while (wait > 0) {
      await this.clock.sleep(wait, attempt.signal);
      wait = bucket.blocked(this.clock.now()) ? this.reserveSlot(attempt, bucket) : 0;
    }
  }

  /**
   * A write waits at most one timeoutMs for its slot in total, and stops if the caller cancels
   * before it is sent; either way nothing reaches VRM.
   */
  private async waitForWriteSlot(attempt: Attempt, signal: AbortSignal): Promise<void> {
    const bucket = this.limiter(attempt.credentials.key);
    const cancelled = () =>
      new VrmError("cancelled", {
        why: "the caller cancelled while the write waited for a rate-limit slot",
        route: attempt.routeId
      });
    let waited = 0;
    let wait = this.reserveSlot(attempt, bucket);
    while (wait > 0) {
      waited += wait;
      if (waited > this.timeoutMs) {
        throw new VrmError("rate_limited", {
          why: `a write waits at most ${this.timeoutMs} ms for a rate-limit slot`,
          retryAfterSeconds: Math.ceil(wait / 1000),
          vrmErrorCode: "local_rate_limit",
          route: attempt.routeId
        });
      }
      try {
        await this.clock.sleep(wait, signal);
      } catch {
        throw cancelled();
      }
      wait = bucket.blocked(this.clock.now()) ? this.reserveSlot(attempt, bucket) : 0;
    }
    if (signal.aborted) throw cancelled();
  }

  private reserveSlot(attempt: Attempt, bucket: TokenBucket): number {
    const now = this.clock.now();
    const wait = bucket.waitFor(now);
    if (wait > this.timeoutMs) {
      throw new VrmError("rate_limited", {
        why: "this server's own VRM rate limiter is saturated (200 requests, then 3 per second)",
        retryAfterSeconds: Math.ceil(wait / 1000),
        vrmErrorCode: "local_rate_limit",
        route: attempt.routeId
      });
    }
    return bucket.reserve(now);
  }

  /** Sends one hop. `deadline` is shared by every hop of the attempt (redirects included). */
  private async send(attempt: Attempt, url: string, redirects: number, deadline: AbortSignal): Promise<VrmResponse> {
    const signal = attempt.signal === undefined ? deadline : AbortSignal.any([attempt.signal, deadline]);
    const headers: Record<string, string> = { Accept: "application/json" };
    // The demo login is the only call without credentials (header undefined).
    if (attempt.credentials.header !== undefined) {
      headers["X-Authorization"] = attempt.credentials.header;
    }
    if (attempt.body !== undefined) headers["Content-Type"] = "application/json";
    const started = this.clock.now();
    const transportError = (error: unknown, phase: string): unknown => {
      if (attempt.signal?.aborted === true) return attempt.signal.reason;
      if (deadline.aborted) {
        return new VrmError("timeout", {
          why: `no complete response within ${this.timeoutMs} ms`,
          route: attempt.routeId
        });
      }
      return new VrmError("network", {
        why: `${phase}: ${replaceSecrets(errorText(error), this.secrets())}`,
        route: attempt.routeId
      });
    };
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: attempt.def.method,
        headers,
        redirect: "manual",
        signal,
        ...(attempt.body === undefined ? {} : { body: attempt.body })
      });
    } catch (error) {
      throw transportError(error, "request failed");
    }
    if (REDIRECT_STATUSES.has(response.status) || response.type === "opaqueredirect") {
      return this.followRedirect(attempt, url, response, redirects, deadline);
    }
    let bytes: Uint8Array;
    try {
      bytes = await this.readBody(attempt, response);
    } catch (error) {
      throw isVrmError(error) ? error : transportError(error, "connection dropped while reading the response");
    }
    this.logger.debug("vrm request", {
      route: attempt.routeId,
      method: attempt.def.method,
      status: response.status,
      durationMs: this.clock.now() - started
    });
    return this.interpret(attempt, response, bytes);
  }

  private async followRedirect(
    attempt: Attempt,
    from: string,
    response: Response,
    redirects: number,
    deadline: AbortSignal
  ): Promise<VrmResponse> {
    await response.body?.cancel();
    const location = response.headers.get("location");
    const target = location === null ? undefined : new URL(location, from);
    const notFollowed = (why: string) =>
      new VrmError("invalid_response", {
        what: "VRM answered with a redirect that was not followed",
        why,
        route: attempt.routeId
      });
    if (target === undefined) throw notFollowed("the redirect has no usable Location header");
    if (target.origin !== new URL(from).origin) {
      throw notFollowed(`it points to another host (${target.host}), and the token is never sent to another host`);
    }
    if (attempt.def.method !== "GET") throw notFollowed("only GET requests follow redirects");
    if (redirects >= MAX_REDIRECTS) throw notFollowed(`more than ${MAX_REDIRECTS} redirects`);
    // Every hop is a request VRM counts against the token's window.
    await this.waitForSlot(attempt);
    return this.send(attempt, target.href, redirects + 1, deadline);
  }

  private async readBody(attempt: Attempt, response: Response): Promise<Uint8Array> {
    const tooLarge = (size: string) =>
      new VrmError("invalid_response", {
        what: "VRM response is too large",
        why: `${size} exceeds the ${attempt.maxBytes} byte limit; ask for a shorter time range`,
        route: attempt.routeId
      });
    const declared = Number(response.headers.get("content-length") ?? Number.NaN);
    if (declared > attempt.maxBytes) {
      await response.body?.cancel();
      throw tooLarge(`${declared} bytes`);
    }
    if (response.body === null) return new Uint8Array(0);
    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > attempt.maxBytes) {
        await reader.cancel();
        throw tooLarge("the response body");
      }
      chunks.push(value);
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  private interpret(attempt: Attempt, response: Response, bytes: Uint8Array): VrmResponse {
    const route = attempt.routeId;
    const status = response.status;
    const contentType = response.headers.get("content-type") ?? "";
    // A body that echoes the credentials loses them here, before any DTO maps, slices or caps a
    // string of it: a cut could split a secret so that the registry's redaction no longer finds it.
    const text =
      attempt.responseType === "binary" && response.ok
        ? ""
        : replaceSecrets(new TextDecoder().decode(bytes), this.secrets());
    const isHtml = /text\/html/i.test(contentType) || /^\s*</.test(text);
    const why = vrmMessage(text, this.secrets());
    const base = { httpStatus: status, route, ...(why === undefined ? {} : { why }) };

    if (!response.ok) {
      if (status === 401) throw new VrmError("auth", base);
      if (status === 403) throw new VrmError("forbidden", base);
      if (status === 404) throw new VrmError("not_found", base);
      if (status === 400 || status === 422) throw new VrmError("bad_request", base);
      if (status === 429) {
        const retryAfter = parseRetryAfter(response.headers.get("retry-after"), this.clock.now());
        throw new VrmError("rate_limited", {
          ...base,
          ...(retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter })
        });
      }
      if (status >= 500) {
        throw new VrmError("upstream_unavailable", {
          ...base,
          why: why ?? (isHtml ? `HTTP ${status} with an HTML error page` : `HTTP ${status}`)
        });
      }
      throw new VrmError("api_error", { ...base, why: why ?? `HTTP ${status}` });
    }

    const ok = (data: unknown): VrmResponse => ({
      route,
      status,
      contentType,
      data,
      asOf: this.clock.now(),
      cached: false,
      stale: false,
      bytes: bytes.byteLength
    });
    // A file download is opaque bytes, except that an HTML page is never the file asked for.
    if (attempt.responseType === "binary" && !isHtml) return ok(bytes);
    if (isHtml && !/xml/i.test(contentType)) {
      throw new VrmError("upstream_unavailable", {
        httpStatus: status,
        route,
        why: "VRM returned an HTML page instead of data (maintenance or proxy error page)"
      });
    }
    if (attempt.responseType === "text") return ok(text);
    let body: unknown;
    try {
      // Redacted again after parsing: a \\u escape in the JSON text can spell a secret that the
      // search over the raw text did not see.
      body = mapStringsDeep(JSON.parse(text), (value) => replaceSecrets(value, this.secrets()));
    } catch {
      throw new VrmError("invalid_response", {
        httpStatus: status,
        route,
        why: `HTTP ${status} with content-type "${contentType}" but the body is not valid JSON`
      });
    }
    if (body !== null && typeof body === "object" && (body as Record<string, unknown>).success === false) {
      const record = body as Record<string, unknown>;
      const code = record.deprecated === true ? "deprecated" : "api_error";
      const vrmCode = vrmErrorCode(record);
      throw new VrmError(code, {
        httpStatus: status,
        route,
        why: why ?? "VRM answered success:false",
        ...(vrmCode === undefined ? {} : { vrmErrorCode: vrmCode })
      });
    }
    return ok(body);
  }
}
