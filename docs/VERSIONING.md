# Versioning

This project follows [Semantic Versioning](https://semver.org/) applied to its MCP contract, as decided in [ADR-007](adr/ADR-007-versioning.md). It is an unofficial project, not affiliated with or endorsed by Victron Energy.

## What the version covers

- Tool names.
- Tool input schemas and output schemas (the `data` part and the `meta` envelope).
- The error contract: `error.code` values and the fields of the structured `error` object.
- Environment variables: names, accepted values and defaults ([CONFIGURATION.md](CONFIGURATION.md)).
- CLI commands and options of `vrm-mcp`.

Tool descriptions and titles are not part of the contract; changing them is a patch, but the snapshot still shows the change for review.

## Rules

| Change                                                                         | Version |
| ------------------------------------------------------------------------------ | ------- |
| Remove or rename a tool, an output field, an env var or a CLI command          | Major   |
| Make an input stricter (new required parameter, narrower enum or range)        | Major   |
| Change the meaning or unit of an existing field                                | Major   |
| Add a tool, toolset, optional input, output field, env var or error code       | Minor   |
| Fix behaviour without changing any schema; update descriptions or dependencies | Patch   |

Changing which toolsets are enabled by default is treated as minor when tools are added to the default set and major when tools are removed from it.

## Deprecation

A tool, field or env var that will be removed is first deprecated: its description (or a startup warning, for env vars) says so and names the replacement. It keeps working for at least one minor release and at least one month, whichever is longer. Example in the code today: `VRM_TOKEN_KIND=Bearer` logs a deprecation warning (`src/config.ts`).

## How it is enforced

- `test/toolsnaps.test.ts` pins the full listed definition of every tool in `test/__toolsnaps__/`. A pull request that changes a snapshot changes the contract; the reviewer checks the diff against the rules above and the planned version bump.
- `test/token-budget.test.ts` records the `tools/list` size so growth is visible.
- Release notes list every snapshot change.

## Moving from 0.x to 1.0

1.0 renames and removes several pre-1.0 tools (for example `vrm_auth_logout` and `vrm_auth_login_as_demo` are gone; demo mode replaces them). [MIGRATION-0.x-to-1.0.md](MIGRATION-0.x-to-1.0.md) maps every 0.x tool to its replacement.
