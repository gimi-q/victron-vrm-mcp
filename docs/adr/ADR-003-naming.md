# ADR-003: Package, binary and registry names

- Status: Accepted, 2026-12-07

## Context

The unscoped npm name `victron-vrm-mcp` and the binary name `victron-vrm-mcp` belong to another author. Installing the wrong package by accident would run someone else's code with the user's VRM token. Directory policies (see ADR-011 and r4 research) also forbid names that suggest an official Victron product.

## Decision

- npm package: `@gimi-q/victron-vrm-mcp`.
- Binary: `vrm-mcp`.
- MCP Registry name and `package.json` `mcpName`: `io.github.gimi-q/victron-vrm-mcp` (also in `src/version.ts`).
- Display name: descriptive ("for Victron VRM"), no Victron logo, no "MCP" or "Plugin" suffix on a brand name.
- Every public description carries the notice "Unofficial. Not affiliated with or endorsed by Victron Energy."
- Tool names are `vrm_` plus lower snake_case, enforced by `PROJECT_NAME` in `src/registry.ts`.

## Consequences

- Install instructions always use the scoped name (`npx -y @gimi-q/victron-vrm-mcp`). A documentation check (`test/docs-hygiene.test.ts`) rejects any instruction to run the unscoped package with npx.
- `src/version.ts` and `package.json` must agree; `src/server.test.ts` keeps them in sync.
