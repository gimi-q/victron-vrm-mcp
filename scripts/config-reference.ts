/**
 * Descriptions for docs/CONFIGURATION.md. Types, ranges and defaults are NOT written here: they
 * are read from the zod schema in src/config.ts (scripts/lib/env-schema.ts). Only variables built
 * without one of the standard helpers ("custom") state their values and default here, from the
 * same exported constants the code uses.
 *
 * The generator fails when a schema variable has no entry here, or an entry names a variable that
 * no longer exists, so the reference cannot fall behind the code.
 */
import { DEFAULTS, LIMITS } from "../src/config.js";
import { ALL_KEYWORD, DEFAULT_TOOLSETS, TOOLSET_NAMES } from "../src/toolsets.js";

export const GROUPS = [
  "VRM access",
  "Tools",
  "Write tier",
  "Privacy",
  "Limits and caching",
  "Logging",
  "HTTP transport"
] as const;
export type Group = (typeof GROUPS)[number];

export interface Reference {
  readonly group: Group;
  readonly description: string;
  /** Only for variables the schema builds without a standard helper. */
  readonly values?: string;
  readonly defaultText?: string;
}

const code = (text: string) => `\`${text}\``;

export const REFERENCE: Readonly<Record<string, Reference>> = {
  VRM_TOKEN: {
    group: "VRM access",
    description:
      'VRM access token, created in the VRM portal under Preferences > Integrations > Access tokens. Must not contain whitespace, `"` or `\\`. Never logged, never part of a tool result. Without it the server still starts and lists its tools; calls return an error that says how to configure one.'
  },
  VRM_TOKEN_KIND: {
    group: "VRM access",
    description:
      "Authorization scheme sent to VRM. Keep `Token` for access tokens. `Bearer` (session JWTs) is deprecated by Victron since 2026-06-01 and logs a warning."
  },
  VRM_DEMO: {
    group: "VRM access",
    description:
      "Use the public VRM demo account (same as `--demo`). The server logs in internally; the demo token is never returned. Results carry `meta.demo: true`. `VRM_TOKEN` is ignored while this is on."
  },
  VRM_TOOLSETS: {
    group: "Tools",
    description: `Comma-separated toolsets to expose. ${code(ALL_KEYWORD)} enables every toolset that is not opt-in; opt-in toolsets must be named. See the toolset table below.`,
    values: [...TOOLSET_NAMES, ALL_KEYWORD].map(code).join(", "),
    defaultText: code(DEFAULT_TOOLSETS.join(","))
  },
  VRM_TOOLS: {
    group: "Tools",
    description:
      "Exact allowlist of tool names, comma-separated. Overrides `VRM_TOOLSETS`. An unknown name is a startup error, so a typo cannot silently hide a tool.",
    values: "tool names (`vrm-mcp tools --all` lists them)",
    defaultText: "unset"
  },
  VRM_READ_ONLY: {
    group: "Tools",
    description:
      "Read-only mode: a tool whose annotations do not say `readOnlyHint: true` is never exposed. It is on unless the write tier is enabled with `VRM_WRITE` and `VRM_WRITE_SITES`; `false` alone has no effect and logs a warning, and `true` together with `VRM_WRITE=1` is refused (ADR-004, ADR-012)."
  },
  VRM_WRITE: {
    group: "Write tier",
    description:
      "Enables the opt-in write tools (toolset `write`, ADR-012). Needs `VRM_WRITE_SITES`. Each write is shown to a human as a plain-language change and sent only after they approve it (MCP elicitation), never retried, read back and audited. Refused together with `VRM_DEMO` or `MCP_HTTP_CREDENTIAL_MODE=per-request`; the hosted Worker never writes."
  },
  VRM_WRITE_SITES: {
    group: "Write tier",
    description:
      "Comma-separated installation ids (idSite) the write tools may change. No wildcard. Must be a subset of `VRM_ALLOWED_SITES` when that is set. A write to any other site is refused before anything is read.",
    values: "positive integer site ids",
    defaultText: "unset (no writes)"
  },
  VRM_WRITE_APPROVAL: {
    group: "Write tier",
    description:
      "Who approves a write. `elicitation`: the server asks the human through the MCP client and refuses clients that cannot ask. `host`: the server relies on the MCP host's own tool-call prompt (the write tools carry `destructiveHint`); weaker, logs a warning."
  },
  VRM_WRITE_MAX_PER_HOUR: {
    group: "Write tier",
    description:
      "Writes this process sends in any rolling hour, across all clients. Further writes are refused with `rate_limited` (`write_budget`) until the oldest leaves the window. Dry runs do not count."
  },
  VRM_AUDIT_LOG: {
    group: "Write tier",
    description:
      "File the write audit lines are appended to (created owner-only), one JSON line per approved, declined, refused or failed write. The same lines always go to stderr at `warn`. A path that cannot be opened, a symlink, anything but a regular file, or a file that group or others can access stops the server at startup; the file stays open, so a later swap of the path cannot redirect the lines.",
    values: "file path",
    defaultText: "unset (stderr only)"
  },
  VRM_ALLOWED_SITES: {
    group: "Privacy",
    description:
      "Comma-separated installation ids (idSite) this server may read. Requests for other sites are refused before they reach VRM, multi-site results are filtered, and routes that cannot be bounded to the list are refused.",
    values: "positive integer site ids",
    defaultText: "unset (every site the token can read)"
  },
  VRM_LOCATION_PRECISION: {
    group: "Privacy",
    description:
      "How precise installation locations in tool results may be: `none` leaves them out, `city` allows a coarse place, `exact` allows coordinates (ADR-005). Location tools are also in the opt-in `location` toolset."
  },
  VRM_EXPOSE_PII: {
    group: "Privacy",
    description:
      "Show emails and names of people in tool results. Off by default: they are masked (for example `d***@example.com`)."
  },
  VRM_TIMEOUT_MS: {
    group: "Limits and caching",
    description:
      "Timeout of one VRM request attempt in milliseconds: the network time of that try, its redirects included. Retries and the wait for a rate-limit slot come on top; a slot wait longer than this is refused at once with `local_rate_limit`."
  },
  VRM_CACHE: {
    group: "Limits and caching",
    description:
      "In-memory response cache, keyed per token and route with per-route TTLs. Stale entries are served only when VRM fails with a retryable error, and are flagged `meta.stale`. Nothing is written to disk."
  },
  VRM_MAX_OUTPUT_BYTES: {
    group: "Limits and caching",
    description:
      "Largest tool result in bytes. A larger result returns an `output_too_large` error with a hint to narrow the request, instead of flooding the model's context."
  },
  LOG_LEVEL: {
    group: "Logging",
    description:
      "Minimum level of the JSON log lines written to stderr (stdout belongs to the stdio transport). Secrets are redacted."
  },
  MCP_TRANSPORT: {
    group: "HTTP transport",
    description: "`stdio` for local clients, `http` for the stateless Streamable HTTP endpoint at `/mcp`."
  },
  MCP_HTTP_HOST: {
    group: "HTTP transport",
    description: "Address the HTTP transport listens on. A non-loopback address requires `MCP_HTTP_AUTH_TOKEN`.",
    values: "host name or IP address",
    defaultText: code(DEFAULTS.httpHost)
  },
  MCP_HTTP_PORT: {
    group: "HTTP transport",
    description: "TCP port of the HTTP transport."
  },
  MCP_HTTP_ALLOWED_HOSTS: {
    group: "HTTP transport",
    description:
      "Extra `Host` and `Origin` values the HTTP transport accepts, comma-separated (`host` or `host:port`). Always accepted besides these: a `Host` of a loopback name on the listening port or the bound address, and an `Origin` on a loopback name at any port. Needed behind a reverse proxy.",
    values: "host names, compared case-insensitively",
    defaultText: "unset (loopback only)"
  },
  MCP_HTTP_AUTH_TOKEN: {
    group: "HTTP transport",
    description: `Bearer token clients must send to the HTTP transport (constant-time comparison). At least ${LIMITS.authTokenMinLength} characters, without whitespace, \`"\` or \`\\\`. Required when \`MCP_HTTP_HOST\` is not a loopback address.`
  },
  MCP_HTTP_CREDENTIAL_MODE: {
    group: "HTTP transport",
    description:
      "Whose VRM token answers HTTP requests: `operator` uses the server's `VRM_TOKEN`; `per-request` uses the caller's `X-VRM-Token` header, with limiter and cache keyed per token (ADR-009). See docs/HOSTED.md."
  },
  MCP_HTTP_BEHIND_TLS: {
    group: "HTTP transport",
    description:
      "Declares that a TLS-terminating proxy sits in front. Required for `per-request` credentials on a non-loopback address or with a non-loopback `MCP_HTTP_ALLOWED_HOSTS` entry; each request that is not to a loopback address and `Host` must then arrive with `X-Forwarded-Proto: https`."
  },
  MCP_HTTP_MAX_BODY_BYTES: {
    group: "HTTP transport",
    description: "Largest HTTP request body accepted, in bytes. Larger bodies get 413 before parsing."
  },
  MCP_HTTP_RATE_LIMIT: {
    group: "HTTP transport",
    description:
      "Requests per minute per client address on the HTTP transport, with bursts up to the same number. Over the limit: 429 with `Retry-After`."
  },
  MCP_HTTP_DRAIN_TIMEOUT_MS: {
    group: "HTTP transport",
    description: "On shutdown, how long in-flight HTTP requests may finish before their connections are closed (ms)."
  },
  MCP_HTTP_ALLOW_UNAUTHENTICATED: {
    group: "HTTP transport",
    description:
      "Accepts serving the operator's `VRM_TOKEN` without `MCP_HTTP_AUTH_TOKEN` when `MCP_HTTP_ALLOWED_HOSTS` names a non-loopback host (a reverse proxy in front). Without it that combination is refused; with it the server logs a warning at startup. Prefer setting `MCP_HTTP_AUTH_TOKEN`."
  }
};

/** Cross-field rules enforced by parseConfig at startup, in plain words. */
export const RULES: readonly string[] = [
  "Empty and whitespace-only values count as unset; surrounding whitespace is trimmed.",
  "An invalid value stops the server with one line on stderr that names every invalid variable. Nothing starts half-configured.",
  `\`MCP_TRANSPORT=http\` on a non-loopback \`MCP_HTTP_HOST\` without \`MCP_HTTP_AUTH_TOKEN\` is refused. A set \`MCP_HTTP_AUTH_TOKEN\` shorter than ${LIMITS.authTokenMinLength} characters is refused. \`VRM_TOKEN\` and \`MCP_HTTP_AUTH_TOKEN\` containing whitespace, \`"\` or \`\\\` are refused (JSON escapes those characters, which would hide the secret from log redaction).`,
  "With `MCP_TRANSPORT=http` and `operator` credentials, a non-loopback host in `MCP_HTTP_ALLOWED_HOSTS` without `MCP_HTTP_AUTH_TOKEN` is refused, because a proxy would hand the operator's VRM account to anyone; `MCP_HTTP_ALLOW_UNAUTHENTICATED=1` turns the refusal into a warning.",
  "With `MCP_TRANSPORT=http`, `MCP_HTTP_CREDENTIAL_MODE=per-request` is refused on a non-loopback `MCP_HTTP_HOST`, or with a non-loopback `MCP_HTTP_ALLOWED_HOSTS` entry, without `MCP_HTTP_BEHIND_TLS=1`, and together with `VRM_DEMO`. `VRM_TOKEN` is then unused for HTTP requests (warning).",
  "`VRM_WRITE=1` without `VRM_WRITE_SITES`, with a write site outside `VRM_ALLOWED_SITES`, with `VRM_DEMO`, with `MCP_HTTP_CREDENTIAL_MODE=per-request` (HTTP), or with `VRM_READ_ONLY=true` is refused.",
  "Warnings (logged, not fatal): `VRM_TOKEN_KIND=Bearer`; `VRM_DEMO` together with `VRM_TOKEN` (the token is ignored); `VRM_READ_ONLY=false`; `VRM_TOOLS` together with a non-default `VRM_TOOLSETS` (the toolsets are ignored); write settings or the `write` toolset without `VRM_WRITE=1`; `VRM_WRITE_APPROVAL=host`.",
  "`vrm-mcp doctor` prints the effective configuration with secrets shown as `<redacted>`."
];
