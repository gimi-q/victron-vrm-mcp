# Architecture

`@gimi-q/victron-vrm-mcp` is a read-only MCP server for the Victron VRM cloud API. It is an unofficial project, not affiliated with or endorsed by Victron Energy.

This page describes the 1.0 core. Every tool is defined on it; the pre-1.0 client and its adapter have been removed.

## Overview

```mermaid
flowchart TD
  client["MCP client (Claude, Cursor, VS Code, ...)"]
  bin["src/bin.ts"] --> cli["src/cli.ts<br/>serve, doctor, tools, --demo"]
  cli --> config["src/config.ts<br/>zod env schema, single read point"]
  cli --> stdio["src/transports/stdio.ts<br/>serveStdio, both eras"]
  cli --> http["src/transports/http.ts<br/>createMcpHandler, Host/Origin/path/auth guard"]
  client <-->|stdio| stdio
  client <-->|Streamable HTTP /mcp| http
  stdio --> factory["src/server.ts<br/>createServerFactory"]
  http --> factory
  factory --> registry["src/registry.ts<br/>registerVrmTool, finalizeTools"]
  registry --> toolsets["src/toolsets.ts<br/>toolsets, VRM_TOOLS, read-only fail-closed"]
  registry --> tools["src/tools/&lt;domain&gt;.ts<br/>declarative tool definitions"]
  tools --> endpoints["src/vrm/endpoints/&lt;domain&gt;.ts<br/>one function per VRM operation"]
  tools --> dto["src/dto/&lt;domain&gt;.ts<br/>output schemas, mapping, PII masking"]
  registry --> sanitize["src/sanitize.ts<br/>output sanitiser"]
  registry --> provenance["src/vrm/provenance.ts<br/>meta: asOf, stale, cached"]
  endpoints --> core["src/vrm/http.ts<br/>VrmHttp request core"]
  provenance --> core
  core --> routes["src/vrm/routes.ts<br/>route allowlist"]
  core --> sites["src/vrm/sites.ts<br/>VRM_ALLOWED_SITES"]
  core --> limiter["src/vrm/limiter.ts<br/>token bucket per token"]
  core --> cache["src/vrm/cache.ts<br/>TTL cache, singleflight, stale-on-error"]
  core --> breaker["src/vrm/breaker.ts<br/>circuit breaker per host, route class and token"]
  core --> retry["src/vrm/retry.ts<br/>Retry-After, jittered back-off"]
  core --> errors["src/vrm/errors.ts<br/>error taxonomy"]
  core -->|HTTPS, X-Authorization| vrm["vrmapi.victronenergy.com/v2"]
  core -->|HTTPS| reports["vrm-reports-api.victronenergy.com"]
```

## Request path of a tool call

1. The transport receives `tools/call`. stdio and HTTP both build servers from the same factory, so they expose the same tools.
2. The SDK validates the arguments against the tool's zod input schema. Invalid arguments become an `isError` result; an unknown tool is a JSON-RPC `-32602` error.
3. The registry wrapper gives the handler a per-call client that records provenance, plus the configuration it may read (`exposePii`, `locationPrecision`, `maxOutputBytes`), the abort signal, a logger and a clock.
4. The handler calls endpoint functions. Each one names a route id from the allowlist and validates the VRM response with zod.
5. The request core expands the route (validated, percent-encoded path parameters), enforces the site allowlist, consults the cache, checks the circuit breaker (once per logical request), waits for the rate limiter, sends the request with a timeout, follows only same-origin redirects (each hop takes a limiter slot, and one timeout covers the attempt including its redirects), caps the response size, and maps every failure to a `VrmError`.
6. The handler maps the VRM response to a DTO. The registry validates the DTO against the output schema, sanitises every string, wraps it as `{ data, meta: { demo, asOf, stale, cached } }`, checks the output budget and returns it as `structuredContent` plus the same JSON as text.
7. Any failure becomes the error contract: an `isError` result whose text says what failed, why, whether a retry helps and after how long, and which tool to try next, plus a second text block with the structured `error` object as JSON. An error result has no `structuredContent`: clients such as MCP Inspector validate `structuredContent` against the success `outputSchema` even when `isError` is true.

## Modules

| Module                                  | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/bin.ts`, `src/cli.ts`              | Executable entry. Parses arguments (`--demo`, `doctor`, `tools`, `--help`, `--version`), reads the configuration once, starts a transport. Startup errors are one line without a stack trace.                                                                                                                                                                                                                                                                                                       |
| `src/config.ts`                         | The only place environment variables are read. A zod schema parses them into a typed `Config`; errors name every invalid variable on one line; `redactConfig` gives a printable copy. See [CONFIGURATION.md](CONFIGURATION.md).                                                                                                                                                                                                                                                                     |
| `src/server.ts`                         | `createServerFactory` builds an `McpServer` with all tools; state that must outlive one server (limiter, cache, breakers, demo login) lives in one `VrmRuntime` per factory. Also holds the server instructions sent to clients.                                                                                                                                                                                                                                                                    |
| `src/transports/stdio.ts`               | `serveStdio` serves the 2026-07-28 era and the 2025 `initialize` era from one factory. stdout carries only JSON-RPC.                                                                                                                                                                                                                                                                                                                                                                                |
| `src/transports/http.ts`                | Stateless Streamable HTTP via `createMcpHandler`, behind an exact `/mcp` path check, Host and Origin allowlists and optional bearer authentication (required off loopback). Admission checks, credentials, per-client rate limits and graceful drain live in `src/transports/http/`.                                                                                                                                                                                                                |
| `src/registry.ts`                       | `defineTool` and `registerVrmTool`: enforces names, titles, the description lint, strict described input schemas, output schemas and annotations; wraps calls with validation, sanitising, the output budget and the error contract.                                                                                                                                                                                                                                                                |
| `src/toolsets.ts`                       | Toolset definitions and selection (`VRM_TOOLSETS`, `VRM_TOOLS`); read-only mode drops any tool not annotated read-only.                                                                                                                                                                                                                                                                                                                                                                             |
| `src/json-schema.ts`                    | Rewrites zod 4 JSON Schemas into a portable form (no type arrays, no `$schema`, no meaningless integer bounds) for Inspector `--strict` and older clients.                                                                                                                                                                                                                                                                                                                                          |
| `src/tools/<domain>.ts`                 | Declarative tool definitions per domain. Logic lives in endpoints and DTOs.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `src/vrm/endpoints/<domain>.ts`         | One function per VRM operation, with a zod schema for the response.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `src/dto/<domain>.ts`, `src/dto/pii.ts` | Output schemas and pure mapping functions; email and name masking.                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `src/vrm/http.ts`                       | The request core described above. Hosts are pinned; only a test-only constructor option can change them. Demo login happens here and the demo token never leaves this module.                                                                                                                                                                                                                                                                                                                       |
| `src/vrm/routes.ts`                     | Allowlist of every route the core can call, with method, host, cache TTL and site policy.                                                                                                                                                                                                                                                                                                                                                                                                           |
| `src/vrm/sites.ts`                      | `VRM_ALLOWED_SITES` enforcement on requests and responses; fails closed.                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `src/vrm/limiter.ts`                    | Token bucket matching VRM's documented limit (capacity 200, one slot every 330 ms), one bucket per token. Any VRM 429 blocks and drains the bucket, for Retry-After or 2 s when VRM sent none, so queued calls pace out at one per 330 ms once the block has passed. The table is LRU, bounded at 1,000 tokens, and never evicts a blocked bucket, nor a depleted one of a token VRM has accepted (answered with anything but 401, 403 or a server error); a token VRM never accepted pins nothing. |
| `src/vrm/lru.ts`                        | Bounded least-recently-used table shared by the limiter and breaker tables: evicts only entries whose loss is harmless (a limiter not blocked and full again, a breaker not open, or any entry of a token VRM never accepted). Hard cap of 2,000: past it a new token is refused with `local_rate_limit`, and tracked tokens keep their state. Blocks (1 hour) and open breakers (5 minutes) are capped, so pinned entries always expire.                                                           |
| `src/vrm/cache.ts`                      | TTL cache keyed by a token hash, method and URL; singleflight; stale-on-error with the original `asOf`; bounded by entry count and bytes.                                                                                                                                                                                                                                                                                                                                                           |
| `src/vrm/breaker.ts`                    | Circuit breaker per host, route class and token hash: opens after 5 consecutive failed requests for 30 s, then lets one probe through. One logical request counts once, however many retries it took. Route class "heavy" (stats, overall stats, GPS download, every Reports API route) has its own breaker, so a slow long-range call cannot pause the other tools. The table is LRU, bounded at 1,000, and never evicts an open breaker.                                                          |
| `src/vrm/retry.ts`                      | Retry-After parsing (seconds or HTTP-date, capped at one hour) and full-jitter back-off. Only GET requests are retried.                                                                                                                                                                                                                                                                                                                                                                             |
| `src/vrm/errors.ts`                     | Error codes (`auth`, `forbidden`, `not_found`, `rate_limited`, `upstream_unavailable`, `timeout`, ...) with default wording and retryability.                                                                                                                                                                                                                                                                                                                                                       |
| `src/vrm/provenance.ts`                 | Per-call wrapper that records the oldest fetch time, staleness and cache use for the result's `meta` block.                                                                                                                                                                                                                                                                                                                                                                                         |
| `src/sanitize.ts`                       | Removes invisible, BiDi, tag and control characters from text that reaches the model; NFC normalisation; length caps.                                                                                                                                                                                                                                                                                                                                                                               |
| `src/time.ts`, `src/units.ts`           | Site-local time presets and unit helpers (ADR-006).                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `src/log.ts`                            | JSON lines on stderr with secret redaction.                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `src/mcp/`                              | Resources, prompts and completions, registered after the tools are finalized (see below).                                                                                                                                                                                                                                                                                                                                                                                                           |

## Resources, prompts and completions

`buildServer` in `src/server.ts` registers them on every server, stdio and HTTP alike, once the tool selection is known. All bodies are JSON (`application/json`) and are validated against a zod schema and sanitised like tool output.

| URI                               | Content                                                                                                           |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `vrm://reference/attribute-codes` | The VRM data-attribute catalogue (id, code, description, unit, data type), read from VRM in `{ data, meta }`.     |
| `vrm://reference/stats`           | Stats types, intervals with their maximum range, and presets, generated from the stats code.                      |
| `vrm://reference/errors`          | Every tool error code with retryability, hint and next tool, generated from `src/vrm/errors.ts` and the registry. |
| `vrm://reference/toolsets`        | Toolsets, their tools and which are enabled on this server.                                                       |
| `vrm://installations/{idSite}`    | A compact site card: last data time, age and a stale flag (30 minutes), alarms, tags and the site's tools.        |

- Prompts (`vrm_daily_health_check`, `vrm_fault_triage`, `vrm_energy_report`, `vrm_fleet_soc_overview`, `vrm_dess_plan_explainer`) name the tools to call in order, with arguments. A step whose tools are not enabled is listed as skipped with the toolset that would serve it; a prompt whose required steps cannot be served is not registered. They never call VRM.
- Completions: `idSite` for the prompts and the template (from the token's installation list through the VRM core cache, filtered by `VRM_ALLOWED_SITES`, at most 100 values), and the stats type and preset enums.
- `VRM_ALLOWED_SITES`: a foreign idSite is refused before any VRM request, as JSON-RPC `-32602` with `data.code: "site_not_allowed"`. Other failures map to `-32602` (bad argument, unknown resource) or `-32603`, with `code`, `retryable`, `retryAfterSeconds` and `hint` in `error.data`.
- Capabilities: `resources` and `prompts` with `listChanged: false` (the lists never change while a server runs), no `subscribe`, and `completions`. On the 2026-07-28 revision, list and read results carry `ttlMs` and `cacheScope`.

## Portability

`src/vrm`, `src/tools`, `src/dto`, `src/sanitize.ts`, `src/time.ts`, `src/units.ts` and `src/log.ts` use Web APIs only, so the same core can run on Cloudflare Workers for a hosted edition. ESLint (`no-restricted-globals`), dependency-cruiser (`.dependency-cruiser.cjs`) and `test/hygiene.test.ts` enforce this.

## Not built yet

- OpenTelemetry export. The JSON access and event logs on stderr are the observability surface in 1.0.
- OAuth for the hosted Worker ([ADR-011](adr/ADR-011-oauth-pattern-b.md)), only with Victron's authorization.
- A write tier (ADR-004), at the earliest in 1.1.

## Related documents

- [TOOLS.md](TOOLS.md): every tool and its inputs, generated from the registry.
- [CONFIGURATION.md](CONFIGURATION.md): every environment variable.
- [API-COVERAGE.md](API-COVERAGE.md): which VRM operations are covered.
- [THREAT_MODEL.md](THREAT_MODEL.md), [PRIVACY.md](PRIVACY.md), [TESTING.md](TESTING.md), [VERSIONING.md](VERSIONING.md).
- [adr/](adr/README.md): the decisions behind this design.
