# ADR-001: MCP SDK v2 (`@modelcontextprotocol/server` 2.4.0) with zod 4

- Status: Accepted, 2026-12-07
- Evidence: Spike S (local branch `v1/spike`, commit `8d5b23e`, never pushed)

## Context

The pre-1.0 server ran on `@modelcontextprotocol/sdk` 1.17.3 with the low-level `Server`, hand-written JSON input schemas, zod 3 and Node 18. v1.0 needs output schemas, titles and annotations on every tool, a hardened stateless HTTP transport, support for both MCP protocol eras (legacy `initialize` up to 2025-11-25, and 2026-07-28 with `server/discover`), and a clean `npm audit`.

Options checked on 2026-12-07:

- A. SDK 1.32.2 (v1 line). Compiles the old code unchanged, but tops out at protocol 2025-11-25. Installs 92 packages (23.9 MB). With zod 3.25.76, `npm audit --omit=dev` reports 1 high (GHSA-mrhx-c7xc-m3w5, fixed in zod 4.6.6).
- B. SDK v2: `@modelcontextprotocol/server` 2.4.0, zod 4.6.7, `@modelcontextprotocol/node` 2.1.2 for the Node HTTP adapter. One factory serves both eras.
- C. v1 now, v2 later. Pays for the migration twice.

## Decision

Option B. Pinned: `@modelcontextprotocol/server@2.4.0`, `@modelcontextprotocol/node@2.1.2`, `zod@4.6.7`; `@modelcontextprotocol/client@2.4.0` as a dev dependency. stdio is served through `serveStdio(factory)` (`src/transports/stdio.ts`) and HTTP through `createMcpHandler(factory, { legacy: "stateless" })` behind our own Host, Origin, path and auth checks (`src/transports/http.ts`).

Spike results that decided it:

- 60/60 checks passed in the v2 client matrix (modern and legacy era, stdio and HTTP).
- A real SDK 1.32.2 client passed on stdio and HTTP.
- Claude Code 2.1.322 negotiated 2026-07-28 by default and 2025-11-25 when forced to legacy; both answered correctly.
- MCP Inspector 2.18.0 `--strict` exited 0.
- Production dependencies fell from 92 packages to 3 (6 with the HTTP adapter), with 0 audit findings.
- Cold start median: 348 / 303 ms on the old stack, 269 / 252 ms on v2 legacy era, 301 ms on v2 modern era.

## Consequences

- Node 20 or newer is required by the SDK; ADR-002 sets 22.
- zod 4 changes error text; tests assert the new wording.
- An unknown tool is now a JSON-RPC `-32602` protocol error, as the spec requires; bad arguments are an `isError` tool result.
- `tools/list` grew from about 4.5k to about 5.9k tokens for the same 41 tools (annotations, titles, output schemas, `$schema`). `src/json-schema.ts` drops `$schema` and other noise, and `test/token-budget.test.ts` caps the result.
- Upstream issues #3236, #3271 and #3136 were open on 2026-12-07; the dual-era tests (`test/dual-era.test.ts`) are the canary.
- Fallback to 1.32.2 stays possible but was not needed.
