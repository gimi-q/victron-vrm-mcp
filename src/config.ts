/**
 * Configuration: the single place environment variables are read.
 *
 * `parseConfig(env)` is pure and takes an injected record, so tests never touch process.env.
 * `getConfig()` reads process.env and is called only from entry files (src/cli.ts); a hygiene
 * test enforces that. Errors are one line and name every invalid variable.
 */
import * as z from "zod";
import { LOG_LEVELS } from "./log.js";
import { ALL_KEYWORD, DEFAULT_TOOLSETS, TOOLSET_NAMES, resolveToolsets } from "./toolsets.js";
import type { LogLevel } from "./log.js";
import type { ToolsetName } from "./toolsets.js";

export type Env = Readonly<Record<string, string | undefined>>;

export const LOCATION_PRECISIONS = ["none", "city", "exact"] as const;
export type LocationPrecision = (typeof LOCATION_PRECISIONS)[number];

export const TOKEN_KINDS = ["Token", "Bearer"] as const;
export type TokenKind = (typeof TOKEN_KINDS)[number];

export const TRANSPORTS = ["stdio", "http"] as const;
export type Transport = (typeof TRANSPORTS)[number];

export interface HttpConfig {
  readonly host: string;
  readonly port: number;
  readonly allowedHosts: readonly string[];
  readonly authToken: string | undefined;
  // HTTP transport hardening (B1-E). Optional so callers that build an HttpConfig by hand keep
  // compiling; parseConfig always fills them and startHttp applies HTTP_DEFAULTS otherwise.
  /** Whose VRM token answers a request: the server's VRM_TOKEN, or the caller's X-VRM-Token header. */
  readonly credentialMode?: CredentialMode;
  /** The operator asserts a TLS-terminating proxy sits in front (required for per-request off loopback). */
  readonly behindTls?: boolean;
  /** Largest accepted request body in bytes. */
  readonly maxBodyBytes?: number;
  /** Requests per minute per client address (token bucket, bursts up to this many). */
  readonly rateLimitPerMinute?: number;
  /** How long shutdown waits for in-flight requests before closing their connections. */
  readonly drainTimeoutMs?: number;
  /**
   * The operator accepts serving the operator VRM token to anyone who can reach an allowed
   * non-loopback host name without MCP_HTTP_AUTH_TOKEN (see unauthenticatedExposure).
   */
  readonly allowUnauthenticated?: boolean;
}

export const CREDENTIAL_MODES = ["operator", "per-request"] as const;

/** Who approves a write: the human through MCP elicitation (default), or the host's own tool prompt. */
export const WRITE_APPROVALS = ["elicitation", "host"] as const;
export type WriteApproval = (typeof WRITE_APPROVALS)[number];

/** The opt-in write tier (ADR-012). Disabled unless VRM_WRITE=1 and VRM_WRITE_SITES are both set. */
export interface WriteConfig {
  readonly enabled: boolean;
  /** Sites the write tools may change; empty when disabled. */
  readonly sites: readonly number[];
  readonly approval: WriteApproval;
  /** Executed writes per rolling hour, across all clients of this process. */
  readonly maxPerHour: number;
  /** Optional file the audit lines are appended to (stderr always gets them). */
  readonly auditLog: string | undefined;
}
export type CredentialMode = (typeof CREDENTIAL_MODES)[number];

export const HTTP_DEFAULTS = {
  credentialMode: "operator",
  behindTls: false,
  maxBodyBytes: 1_048_576,
  rateLimitPerMinute: 300,
  drainTimeoutMs: 10_000,
  allowUnauthenticated: false
} as const satisfies Required<
  Pick<
    HttpConfig,
    "credentialMode" | "behindTls" | "maxBodyBytes" | "rateLimitPerMinute" | "drainTimeoutMs" | "allowUnauthenticated"
  >
>;

export const HTTP_LIMITS = {
  maxBodyBytes: { min: 1_024, max: 4_194_304 },
  rateLimitPerMinute: { min: 1, max: 100_000 },
  drainTimeoutMs: { min: 0, max: 120_000 }
} as const;

export interface Config {
  readonly token: string | undefined;
  readonly tokenKind: TokenKind;
  readonly demo: boolean;
  readonly timeoutMs: number;
  readonly cache: boolean;
  readonly toolsets: readonly ToolsetName[];
  readonly tools: readonly string[] | undefined;
  readonly readOnly: boolean;
  readonly allowedSites: readonly number[] | undefined;
  readonly locationPrecision: LocationPrecision;
  readonly exposePii: boolean;
  readonly logLevel: LogLevel;
  readonly maxOutputBytes: number;
  readonly transport: Transport;
  readonly http: HttpConfig;
  readonly write: WriteConfig;
}

export interface ParsedConfig {
  readonly config: Config;
  /** Non-fatal notices (deprecations, ignored settings), one line each. */
  readonly warnings: readonly string[];
}

export class ConfigError extends Error {
  override readonly name = "ConfigError";
}

export const DEFAULTS = {
  timeoutMs: 30_000,
  writeMaxPerHour: 20,
  maxOutputBytes: 100_000,
  httpHost: "127.0.0.1",
  httpPort: 3000
} as const;

export const LIMITS = {
  timeoutMs: { min: 1_000, max: 120_000 },
  maxOutputBytes: { min: 1_024, max: 1_000_000 },
  writeMaxPerHour: { min: 1, max: 1_000 },
  authTokenMinLength: 32
} as const;

const TRUE_WORDS = ["1", "true", "yes", "on"];
const FALSE_WORDS = ["0", "false", "no", "off"];

/** Empty and whitespace-only values count as unset. */
const blankToUndefined = (value: unknown): unknown =>
  typeof value === "string" && value.trim() === "" ? undefined : typeof value === "string" ? value.trim() : value;

function flag(name: string, fallback: boolean) {
  return z.preprocess(
    blankToUndefined,
    z
      .string()
      .optional()
      .transform((value, ctx) => {
        if (value === undefined) return fallback;
        const lower = value.toLowerCase();
        if (TRUE_WORDS.includes(lower)) return true;
        if (FALSE_WORDS.includes(lower)) return false;
        ctx.addIssue({
          code: "custom",
          message: `${name} must be one of ${[...TRUE_WORDS, ...FALSE_WORDS].join("|")}`
        });
        return z.NEVER;
      })
  );
}

function intInRange(name: string, min: number, max: number, fallback: number) {
  return z.preprocess(
    blankToUndefined,
    z
      .string()
      .optional()
      .transform((value, ctx) => {
        if (value === undefined) return fallback;
        const parsed = /^\d+$/.test(value) ? Number(value) : Number.NaN;
        if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
          ctx.addIssue({ code: "custom", message: `${name} must be an integer from ${min} to ${max}` });
          return z.NEVER;
        }
        return parsed;
      })
  );
}

function oneOf<const T extends readonly [string, ...string[]]>(name: string, values: T, fallback: T[number]) {
  return z.preprocess(
    blankToUndefined,
    z
      .string()
      .optional()
      .transform((value, ctx): T[number] => {
        if (value === undefined) return fallback;
        const match = values.find((candidate) => candidate.toLowerCase() === value.toLowerCase());
        if (match === undefined) {
          ctx.addIssue({ code: "custom", message: `${name} must be one of ${values.join("|")}` });
          return z.NEVER;
        }
        return match;
      })
  );
}

const csv = (value: string | undefined): string[] | undefined =>
  value
    ?.split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");

const toolsetList = z.preprocess(
  blankToUndefined,
  z
    .string()
    .optional()
    .transform((value, ctx): ToolsetName[] => {
      const names = csv(value) ?? [...DEFAULT_TOOLSETS];
      const valid = new Set<string>([...TOOLSET_NAMES, ALL_KEYWORD]);
      const unknown = names.filter((name) => !valid.has(name));
      if (unknown.length > 0) {
        ctx.addIssue({
          code: "custom",
          message: `VRM_TOOLSETS has unknown toolset(s) ${unknown.join(",")}; valid: ${[...TOOLSET_NAMES, ALL_KEYWORD].join(",")}`
        });
        return z.NEVER;
      }
      return resolveToolsets(names);
    })
);

const TOOL_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
const toolList = z.preprocess(
  blankToUndefined,
  z
    .string()
    .optional()
    .transform((value, ctx): string[] | undefined => {
      const names = csv(value);
      if (names === undefined) return undefined;
      const bad = names.filter((name) => !TOOL_NAME.test(name));
      if (bad.length > 0) {
        ctx.addIssue({ code: "custom", message: `VRM_TOOLS has invalid tool name(s) ${bad.join(",")}` });
        return z.NEVER;
      }
      return [...new Set(names)];
    })
);

const siteList = (name: string) =>
  z.preprocess(
    blankToUndefined,
    z
      .string()
      .optional()
      .transform((value, ctx): number[] | undefined => {
        const parts = csv(value);
        if (parts === undefined) return undefined;
        const ids = parts.map((part) => (/^[1-9]\d{0,15}$/.test(part) ? Number(part) : Number.NaN));
        if (ids.some((id) => !Number.isSafeInteger(id))) {
          ctx.addIssue({ code: "custom", message: `${name} must be a comma-separated list of positive site ids` });
          return z.NEVER;
        }
        return [...new Set(ids)];
      })
  );

const optionalSecret = (name: string) =>
  z.preprocess(
    blankToUndefined,
    z
      .string()
      .optional()
      // " and \ are escaped in JSON text, where a redaction search for the raw secret would miss
      // them (release review WS1 F5); real VRM and bearer tokens never contain them.
      .refine((value) => value === undefined || !/[\s"\\]/.test(value), {
        error: `${name} must not contain whitespace, " or \\`
      })
  );

const hostList = z.preprocess(
  blankToUndefined,
  z
    .string()
    .optional()
    .transform((value) => (csv(value) ?? []).map((host) => host.toLowerCase()))
);

const EnvSchema = z.object({
  VRM_TOKEN: optionalSecret("VRM_TOKEN"),
  VRM_TOKEN_KIND: oneOf("VRM_TOKEN_KIND", TOKEN_KINDS, "Token"),
  VRM_DEMO: flag("VRM_DEMO", false),
  VRM_TIMEOUT_MS: intInRange("VRM_TIMEOUT_MS", LIMITS.timeoutMs.min, LIMITS.timeoutMs.max, DEFAULTS.timeoutMs),
  VRM_CACHE: flag("VRM_CACHE", true),
  VRM_TOOLSETS: toolsetList,
  VRM_TOOLS: toolList,
  VRM_READ_ONLY: flag("VRM_READ_ONLY", true),
  VRM_ALLOWED_SITES: siteList("VRM_ALLOWED_SITES"),
  VRM_LOCATION_PRECISION: oneOf("VRM_LOCATION_PRECISION", LOCATION_PRECISIONS, "none"),
  VRM_EXPOSE_PII: flag("VRM_EXPOSE_PII", false),
  LOG_LEVEL: oneOf("LOG_LEVEL", LOG_LEVELS, "info"),
  VRM_MAX_OUTPUT_BYTES: intInRange(
    "VRM_MAX_OUTPUT_BYTES",
    LIMITS.maxOutputBytes.min,
    LIMITS.maxOutputBytes.max,
    DEFAULTS.maxOutputBytes
  ),
  MCP_TRANSPORT: oneOf("MCP_TRANSPORT", TRANSPORTS, "stdio"),
  MCP_HTTP_HOST: z.preprocess(blankToUndefined, z.string().optional()),
  MCP_HTTP_PORT: intInRange("MCP_HTTP_PORT", 1, 65_535, DEFAULTS.httpPort),
  MCP_HTTP_ALLOWED_HOSTS: hostList,
  MCP_HTTP_AUTH_TOKEN: optionalSecret("MCP_HTTP_AUTH_TOKEN"),
  // HTTP transport hardening (B1-E)
  MCP_HTTP_CREDENTIAL_MODE: oneOf("MCP_HTTP_CREDENTIAL_MODE", CREDENTIAL_MODES, HTTP_DEFAULTS.credentialMode),
  MCP_HTTP_BEHIND_TLS: flag("MCP_HTTP_BEHIND_TLS", HTTP_DEFAULTS.behindTls),
  MCP_HTTP_MAX_BODY_BYTES: intInRange(
    "MCP_HTTP_MAX_BODY_BYTES",
    HTTP_LIMITS.maxBodyBytes.min,
    HTTP_LIMITS.maxBodyBytes.max,
    HTTP_DEFAULTS.maxBodyBytes
  ),
  MCP_HTTP_RATE_LIMIT: intInRange(
    "MCP_HTTP_RATE_LIMIT",
    HTTP_LIMITS.rateLimitPerMinute.min,
    HTTP_LIMITS.rateLimitPerMinute.max,
    HTTP_DEFAULTS.rateLimitPerMinute
  ),
  MCP_HTTP_DRAIN_TIMEOUT_MS: intInRange(
    "MCP_HTTP_DRAIN_TIMEOUT_MS",
    HTTP_LIMITS.drainTimeoutMs.min,
    HTTP_LIMITS.drainTimeoutMs.max,
    HTTP_DEFAULTS.drainTimeoutMs
  ),
  MCP_HTTP_ALLOW_UNAUTHENTICATED: flag("MCP_HTTP_ALLOW_UNAUTHENTICATED", HTTP_DEFAULTS.allowUnauthenticated),
  // Write tier (ADR-012)
  VRM_WRITE: flag("VRM_WRITE", false),
  VRM_WRITE_SITES: siteList("VRM_WRITE_SITES"),
  VRM_WRITE_APPROVAL: oneOf("VRM_WRITE_APPROVAL", WRITE_APPROVALS, "elicitation"),
  VRM_WRITE_MAX_PER_HOUR: intInRange(
    "VRM_WRITE_MAX_PER_HOUR",
    LIMITS.writeMaxPerHour.min,
    LIMITS.writeMaxPerHour.max,
    DEFAULTS.writeMaxPerHour
  ),
  VRM_AUDIT_LOG: z.preprocess(blankToUndefined, z.string().optional())
});

/** True for hosts that only accept local connections. */
export function isLoopbackHost(host: string): boolean {
  const bare = host.toLowerCase().replace(/^\[(.*)\]$/, "$1");
  return bare === "localhost" || bare === "::1" || /^127(\.\d{1,3}){3}$/.test(bare);
}

/** The host part of an MCP_HTTP_ALLOWED_HOSTS entry ("host", "host:port", "[v6]" or "[v6]:port"). */
export function hostOfEntry(entry: string): string {
  if (entry.startsWith("[")) return entry.slice(0, entry.indexOf("]") + 1);
  return entry.split(":").length === 2 ? (entry.split(":")[0] as string) : entry;
}

/** The MCP_HTTP_ALLOWED_HOSTS entries that name a host other than loopback (a proxy in front). */
export function publicAllowedHosts(allowedHosts: readonly string[]): string[] {
  return allowedHosts.filter((entry) => !isLoopbackHost(hostOfEntry(entry)));
}

/**
 * Whether per-request credentials can travel beyond this machine: on a non-loopback bind, or on a
 * loopback bind that a proxy serves under a public host name (release review 2, WS1 C3). Either
 * way MCP_HTTP_BEHIND_TLS=1 is required, and each such request must arrive over HTTPS.
 */
export function perRequestLeavesLoopback(host: string, allowedHosts: readonly string[]): boolean {
  return !isLoopbackHost(host) || publicAllowedHosts(allowedHosts).length > 0;
}

/**
 * The allowed host names that are not loopback, when the configuration would serve the operator's
 * VRM token to anyone who reaches them: operator credentials, no MCP_HTTP_AUTH_TOKEN. A loopback
 * bind is not enough protection once a reverse proxy forwards a public host name to it (release
 * review WS1 F2). Empty when the configuration is safe or the operator opted in.
 */
export function unauthenticatedExposure(config: {
  readonly credentialMode?: CredentialMode | undefined;
  readonly authToken: string | undefined;
  readonly allowedHosts: readonly string[];
}): string[] {
  if ((config.credentialMode ?? HTTP_DEFAULTS.credentialMode) !== "operator" || config.authToken !== undefined)
    return [];
  return publicAllowedHosts(config.allowedHosts);
}

/** The refusal (or, with MCP_HTTP_ALLOW_UNAUTHENTICATED=1, the warning) for unauthenticatedExposure. */
export function exposureMessage(hosts: readonly string[], allowed: boolean): string {
  const what = `MCP_HTTP_ALLOWED_HOSTS (${hosts.join(", ")}) makes this server reachable beyond loopback, and without MCP_HTTP_AUTH_TOKEN every caller gets the operator's VRM_TOKEN`;
  return allowed
    ? `WARNING: ${what}. MCP_HTTP_ALLOW_UNAUTHENTICATED=1 accepts that; anyone who reaches the proxy can read this VRM account.`
    : `${what}: set MCP_HTTP_AUTH_TOKEN, or MCP_HTTP_ALLOW_UNAUTHENTICATED=1 to accept the exposure`;
}

function crossFieldChecks(parsed: z.infer<typeof EnvSchema>, warnings: string[]): string[] {
  const errors: string[] = [];
  const host = parsed.MCP_HTTP_HOST ?? DEFAULTS.httpHost;
  const authToken = parsed.MCP_HTTP_AUTH_TOKEN;
  if (parsed.MCP_TRANSPORT === "http" && !isLoopbackHost(host) && authToken === undefined) {
    errors.push(`MCP_HTTP_AUTH_TOKEN is required when MCP_HTTP_HOST (${host}) is not a loopback address`);
  }
  if (authToken !== undefined && authToken.length < LIMITS.authTokenMinLength) {
    errors.push(`MCP_HTTP_AUTH_TOKEN must be at least ${LIMITS.authTokenMinLength} characters`);
  }
  const exposed = unauthenticatedExposure({
    credentialMode: parsed.MCP_HTTP_CREDENTIAL_MODE,
    authToken,
    allowedHosts: parsed.MCP_HTTP_ALLOWED_HOSTS
  });
  if (parsed.MCP_TRANSPORT === "http" && exposed.length > 0) {
    if (parsed.MCP_HTTP_ALLOW_UNAUTHENTICATED) warnings.push(exposureMessage(exposed, true));
    else errors.push(exposureMessage(exposed, false));
  }
  // HTTP transport hardening (B1-E)
  if (parsed.MCP_TRANSPORT === "http" && parsed.MCP_HTTP_CREDENTIAL_MODE === "per-request") {
    if (perRequestLeavesLoopback(host, parsed.MCP_HTTP_ALLOWED_HOSTS) && !parsed.MCP_HTTP_BEHIND_TLS) {
      errors.push(
        "MCP_HTTP_CREDENTIAL_MODE=per-request sends VRM tokens over the network: with a non-loopback MCP_HTTP_HOST or MCP_HTTP_ALLOWED_HOSTS entry, set MCP_HTTP_BEHIND_TLS=1 behind a TLS-terminating proxy"
      );
    }
    if (parsed.VRM_DEMO) errors.push("MCP_HTTP_CREDENTIAL_MODE=per-request cannot be combined with VRM_DEMO");
    if (parsed.VRM_TOKEN !== undefined) {
      warnings.push("MCP_HTTP_CREDENTIAL_MODE=per-request: VRM_TOKEN is not used for HTTP requests.");
    }
  }
  if (parsed.VRM_TOKEN_KIND === "Bearer") {
    warnings.push(
      "VRM_TOKEN_KIND=Bearer is deprecated by Victron since 2026-06-01; create an access token and use VRM_TOKEN_KIND=Token."
    );
  }
  if (parsed.VRM_DEMO && parsed.VRM_TOKEN !== undefined) {
    warnings.push("VRM_DEMO is on, so VRM_TOKEN is ignored and the public VRM demo account is used.");
  }
  if (!parsed.VRM_READ_ONLY) {
    warnings.push(
      "VRM_READ_ONLY=false has no effect: the write tools are enabled with VRM_WRITE=1 and VRM_WRITE_SITES (ADR-012)."
    );
  }
  errors.push(...writeChecks(parsed, warnings));
  if (parsed.VRM_TOOLS !== undefined && parsed.VRM_TOOLSETS.join(",") !== DEFAULT_TOOLSETS.join(",")) {
    warnings.push("VRM_TOOLS is set, so VRM_TOOLSETS is ignored.");
  }
  return errors;
}

/** The write tier is off unless it is asked for explicitly, and then only within narrow bounds. */
function writeChecks(parsed: z.infer<typeof EnvSchema>, warnings: string[]): string[] {
  const sites = parsed.VRM_WRITE_SITES;
  if (!parsed.VRM_WRITE) {
    const unused = [
      ...(sites === undefined ? [] : ["VRM_WRITE_SITES"]),
      ...(parsed.VRM_WRITE_APPROVAL === "host" ? ["VRM_WRITE_APPROVAL"] : []),
      ...(parsed.VRM_AUDIT_LOG === undefined ? [] : ["VRM_AUDIT_LOG"])
    ];
    if (unused.length > 0) warnings.push(`${unused.join(", ")} has no effect without VRM_WRITE=1.`);
    if (parsed.VRM_TOOLSETS.includes("write")) {
      warnings.push("VRM_TOOLSETS names write, but VRM_WRITE is off, so no write tool is listed.");
    }
    return [];
  }
  const errors: string[] = [];
  if (sites === undefined) {
    errors.push("VRM_WRITE=1 needs VRM_WRITE_SITES: the comma-separated site ids this server may change");
  }
  const allowed = parsed.VRM_ALLOWED_SITES;
  const outside = allowed === undefined ? [] : (sites ?? []).filter((id) => !allowed.includes(id));
  if (outside.length > 0) {
    errors.push(`VRM_WRITE_SITES must be a subset of VRM_ALLOWED_SITES; not allowed: ${outside.join(",")}`);
  }
  if (parsed.VRM_DEMO) errors.push("VRM_WRITE cannot be combined with VRM_DEMO: the demo account is never written to");
  if (parsed.MCP_TRANSPORT === "http" && parsed.MCP_HTTP_CREDENTIAL_MODE === "per-request") {
    errors.push("VRM_WRITE cannot be combined with MCP_HTTP_CREDENTIAL_MODE=per-request");
  }
  if (parsed.VRM_WRITE_APPROVAL === "host") {
    warnings.push(
      "VRM_WRITE_APPROVAL=host: writes rely on the MCP host's own tool-call prompt instead of a server-side approval request; this is weaker (ADR-012)."
    );
  }
  return errors;
}

/** True when the raw variable is set to one of the words that mean true. */
const saysTrue = (value: string | undefined): boolean => TRUE_WORDS.includes((value ?? "").trim().toLowerCase());

/** Parses an environment record into a Config. Throws ConfigError with a one-line message. */
export function parseConfig(env: Env): ParsedConfig {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    const messages = result.error.issues.map((issue) => issue.message);
    throw new ConfigError(`Invalid configuration: ${messages.join("; ")}`);
  }
  const parsed = result.data;
  const warnings: string[] = [];
  const errors = crossFieldChecks(parsed, warnings);
  if (parsed.VRM_WRITE && saysTrue(env.VRM_READ_ONLY)) {
    errors.push("VRM_READ_ONLY=true contradicts VRM_WRITE=1; remove one of them");
  }
  if (errors.length > 0) {
    throw new ConfigError(`Invalid configuration: ${errors.join("; ")}`);
  }
  const writing = parsed.VRM_WRITE;
  const config: Config = {
    token: parsed.VRM_DEMO ? undefined : parsed.VRM_TOKEN,
    tokenKind: parsed.VRM_TOKEN_KIND,
    demo: parsed.VRM_DEMO,
    timeoutMs: parsed.VRM_TIMEOUT_MS,
    cache: parsed.VRM_CACHE,
    toolsets:
      writing && !parsed.VRM_TOOLSETS.includes("write") ? [...parsed.VRM_TOOLSETS, "write"] : parsed.VRM_TOOLSETS,
    tools: parsed.VRM_TOOLS,
    readOnly: !writing,
    allowedSites: parsed.VRM_ALLOWED_SITES,
    locationPrecision: parsed.VRM_LOCATION_PRECISION,
    exposePii: parsed.VRM_EXPOSE_PII,
    logLevel: parsed.LOG_LEVEL,
    maxOutputBytes: parsed.VRM_MAX_OUTPUT_BYTES,
    transport: parsed.MCP_TRANSPORT,
    http: {
      host: parsed.MCP_HTTP_HOST ?? DEFAULTS.httpHost,
      port: parsed.MCP_HTTP_PORT,
      allowedHosts: parsed.MCP_HTTP_ALLOWED_HOSTS,
      authToken: parsed.MCP_HTTP_AUTH_TOKEN,
      // HTTP transport hardening (B1-E)
      credentialMode: parsed.MCP_HTTP_CREDENTIAL_MODE,
      behindTls: parsed.MCP_HTTP_BEHIND_TLS,
      maxBodyBytes: parsed.MCP_HTTP_MAX_BODY_BYTES,
      rateLimitPerMinute: parsed.MCP_HTTP_RATE_LIMIT,
      drainTimeoutMs: parsed.MCP_HTTP_DRAIN_TIMEOUT_MS,
      allowUnauthenticated: parsed.MCP_HTTP_ALLOW_UNAUTHENTICATED
    },
    write: {
      enabled: writing,
      sites: writing ? (parsed.VRM_WRITE_SITES as number[]) : [],
      approval: parsed.VRM_WRITE_APPROVAL,
      maxPerHour: parsed.VRM_WRITE_MAX_PER_HOUR,
      auditLog: writing ? parsed.VRM_AUDIT_LOG : undefined
    }
  };
  return { config, warnings };
}

/** Reads process.env. Call only from entry files (src/cli.ts). */
export function getConfig(env: Env = process.env): ParsedConfig {
  return parseConfig(env);
}

const describeSecret = (value: string | undefined): string => (value === undefined ? "<unset>" : "<redacted>");

/** The effective configuration with secrets replaced, safe to print (doctor) or log. */
export function redactConfig(config: Config): Record<string, unknown> {
  return {
    ...config,
    token: describeSecret(config.token),
    http: { ...config.http, authToken: describeSecret(config.http.authToken) }
  };
}
