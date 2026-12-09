# ADR-002: Node.js 22 or newer, tested on 22 and 24

- Status: Accepted, 2026-12-07

## Context

The SDK (ADR-001) needs Node 20 or newer. Node 20 left LTS support in 2026. MCP Inspector 2.18.0 declares engines `^22.23.4 || ^24.22.1 || >=26.12.1`. Users run the server on macOS, Windows and Linux, often through `npx` inside a desktop client.

## Decision

- `engines.node` is `>=22` in `package.json`.
- CI runs the test suite on Node 22 and 24 (26 when it is available on the runners).
- The packaged artifact (`npm pack`, installed into an empty directory, started over stdio) is smoke-tested on Ubuntu, macOS and Windows.
- The Inspector `--strict` gate runs on a Node version inside its engines range.
- `src/vrm`, `src/tools`, `src/dto` and the pure helpers use Web APIs only (fetch, AbortSignal, TextEncoder, `crypto.subtle`), so a Cloudflare Workers edition can reuse them. ESLint, dependency-cruiser and `test/hygiene.test.ts` enforce this.

## Consequences

- Users on Node 18 or 20 must upgrade; the README states the requirement.
- `.env` loading uses Node's own `--env-file`; the `dotenv` dependency is gone.
- Windows-specific problems (path quoting, `npx` shims) are caught by the packaged smoke test rather than by users.
