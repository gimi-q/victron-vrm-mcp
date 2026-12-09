# ADR-007: SemVer over the tool contract

- Status: Accepted, 2026-12-07

## Context

The public interface of an MCP server is not a library API. It is the set of tool names, their input and output schemas, the error contract and the environment variables. Clients and saved prompts break when any of these change.

## Decision

- SemVer applies to: tool names, input schemas, output schemas, the error contract (`error.code` values), environment variable names and meanings, and CLI commands.
- Major: removing or renaming a tool, removing an output field, making an input stricter, removing or renaming an env var.
- Minor: new tools, new optional inputs, new output fields, new env vars, new toolsets.
- Patch: fixes that keep every schema the same, description wording, dependency updates.
- Deprecation: a deprecated tool or env var keeps working for at least one minor release and one month, whichever is longer, and says so in its description or a startup warning.
- The toolsnap test (`test/toolsnaps.test.ts`, snapshots in `test/__toolsnaps__/`) pins every tool definition. A changed snapshot in a pull request is the signal that the contract changed; the reviewer checks it against the version bump.
- The move from 0.x to 1.0 is documented in `MIGRATION-0.x-to-1.0.md`. Amended 2026-12-08: the optional `VRM_LEGACY_TOOL_NAMES` aliases were not built. 0.x was never published to npm, most names are unchanged, and the renamed tools also changed their inputs, so an alias would not keep an old call working.

## Consequences

- Every release note lists snapshot changes.
- See `docs/VERSIONING.md` for the practical rules.
