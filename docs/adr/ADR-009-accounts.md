# ADR-009: Accounts and credential modes

- Status: Accepted, 2026-12-07 (HTTP credential modes: decided in the plan, implementation by B1-E)

## Context

VRM access tokens have no scopes and inherit all rights of their user. On stdio, one process serves one user. On HTTP, one server may serve several clients, and MCP forbids passing an MCP access token through to an upstream API. Directory research (r4) found that Claude custom connectors accept only standard header names (`authorization`, `x-api-key`, `x-auth-token`) without special approval, and that Grok, Mistral and Perplexity accept `Authorization` too.

## Decision

- v1.0 stdio: one token from `VRM_TOKEN` (`src/config.ts`), sent as `X-Authorization: Token <t>`. `VRM_TOKEN_KIND=Bearer` is accepted with a deprecation warning (Victron deprecated Bearer tokens from 2026-06-01).
- Demo mode (`--demo` / `VRM_DEMO=1`) uses the public demo account; the server logs in internally and never returns the demo token.
- HTTP credential modes:
  - `operator` (default): the server uses its own `VRM_TOKEN`; clients authenticate to the server with `MCP_HTTP_AUTH_TOKEN` (bearer, constant-time compare, at least 32 characters, required on non-loopback hosts). Implemented in `src/transports/http.ts`.
  - `per-request`: the client sends its own VRM token, accepted only over loopback or TLS. As built: the self-hosted server reads `X-VRM-Token`, because `Authorization` carries its own `MCP_HTTP_AUTH_TOKEN`; the hosted Worker, which has no bearer token of its own, reads `Authorization: Token|Bearer <vrm>` or `x-api-key` ([HOSTED.md](../HOSTED.md)).
- Rate limiter and cache are isolated per token: limiter buckets and cache keys use a SHA-256 of the token (`src/vrm/http.ts`, `src/vrm/cache.ts`).
- The VRM token is never accepted in a query string.

## Consequences

- Multi-account use on stdio means one server entry per account.
- The per-request mode makes the server hold user tokens for the length of a request only; nothing is stored.
