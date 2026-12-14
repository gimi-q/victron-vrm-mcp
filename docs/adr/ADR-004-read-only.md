# ADR-004: Read-only v1.0

- Status: Accepted, 2026-12-07. Revised by [ADR-012](ADR-012-write-tier.md) on 2026-12-10: read-only by default; write tier per ADR-012.

## Context

The VRM API can change installation settings, alarms, users, tags and Dynamic ESS schedules. A model that can call write tools can be steered by prompt injection in data it reads (site names, notes, alarm names). VRM access tokens have no scopes: a token can do everything its user can (r2 research).

## Decision

- v1.0 ships read-only tools only. Every tool carries `readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true` (`READ_ONLY_ANNOTATIONS` in `src/registry.ts`).
- Read-only mode is the only mode and fails closed: `selectTools` in `src/toolsets.ts` drops any tool whose annotations do not say `readOnlyHint: true`. `VRM_READ_ONLY=false` only produces a warning (`src/config.ts`).
- The route allowlist (`src/vrm/routes.ts`) contains GET routes plus a few documented POST lookups and report generators that do not change state.
- The pre-1.0 tools `vrm_auth_logout` (side effect) and `vrm_auth_login_as_demo` (put a token into model context) are removed. Demo mode (`--demo`, `VRM_DEMO=1`) replaces them; the demo token never leaves `src/vrm/http.ts`.
- A write tier is designed later (threat model update and its own ADR) for v1.1 at the earliest. ADR-012 is that design: with `VRM_WRITE` off, everything above still holds.

## Consequences

- Users who want to change settings use the VRM portal.
- `test/invariants.test.ts` asserts the annotations of every tool; a write tool cannot slip in unnoticed.
