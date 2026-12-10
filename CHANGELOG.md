# Changelog

All notable changes to this project are recorded here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html) over tool names, input and output schemas and environment variables ([VERSIONING.md](docs/VERSIONING.md)).

Unofficial project, not affiliated with or endorsed by Victron Energy.

## Unreleased

### Added

- Opt-in write tier ([ADR-012](docs/adr/ADR-012-write-tier.md)), off by default and invisible until `VRM_WRITE=1` and `VRM_WRITE_SITES` are set. Ten tools in the new `write` toolset: `vrm_clear_alarm`, `vrm_create_alarm_rule`, `vrm_update_alarm_rule`, `vrm_delete_alarm_rule`, `vrm_add_installation_tag`, `vrm_remove_installation_tag`, `vrm_set_favorite`, `vrm_reset_forecasts`, `vrm_update_site_settings` and `vrm_update_dynamic_ess_settings` (high risk).
- Every write is shown to a person as a server-written "before -> after" summary and sent only after they approve it through MCP elicitation (a 2026-07-28 round trip, or `elicitation/create` on 2025-era stdio). It is sent once, never retried, read back and verified, and audited on stderr and optionally in `VRM_AUDIT_LOG`. `dry_run: true` previews without asking. Clients without elicitation are refused unless the operator sets `VRM_WRITE_APPROVAL=host`.
- Settings: `VRM_WRITE`, `VRM_WRITE_SITES`, `VRM_WRITE_APPROVAL`, `VRM_WRITE_MAX_PER_HOUR` (default 20) and `VRM_AUDIT_LOG`. `vrm-mcp doctor` reports the write setting.
- Error code `approval_required` for a write that could not be approved.

### Changed

- Read-only by default instead of read-only only (ADR-004 revised by ADR-012). With `VRM_WRITE` off, tools/list and behaviour are unchanged.
- The hosted Worker refuses to start with `VRM_WRITE` or `VRM_WRITE_SITES` set.

## 1.0.0 - Unreleased

A rewrite of every tool on a new core. Tool names, inputs and results changed; [MIGRATION-0.x-to-1.0.md](docs/MIGRATION-0.x-to-1.0.md) maps each 0.x tool to its replacement.

### Added

- Demo mode: `--demo` or `VRM_DEMO=1` reads Victron's public demo account. The server signs in itself and never returns the demo session token.
- Command line: `vrm-mcp doctor` checks the token, rights, sites and rate headroom; `vrm-mcp tools [--all]` lists tools; `--help` and `--version`.
- Toolsets: `VRM_TOOLSETS` (default `core,composites`) and the exact allowlist `VRM_TOOLS`, so a client only pays context tokens for the tools it uses. The opt-in toolsets `widgets`, `location` and `admin-readonly` are never enabled by `all`.
- Answer-shaped tools: `vrm_get_live_status` (with a stale flag per reading), `vrm_get_energy_summary` (site-local periods), `vrm_site_health_check` and `vrm_capabilities`.
- Fleet tools on a shared engine with a bounded pool, a time budget, progress notifications and a resume cursor: `vrm_fleet_alarm_summary` and `vrm_fleet_soc_overview`.
- Alarm history from `/installations/{idSite}/alarm-log` as `vrm_get_alarm_log`, next to `vrm_get_alarm_rules` for the configured rules.
- VRM Reports API: `vrm_download_report` (CSV parsed into typed columns with blank cells as null, or XLSX as an embedded file), `vrm_get_production_report` and `vrm_get_alarms_report`, on a pinned host.
- Dynamic ESS: `vrm_get_dynamic_ess` (scheduler inputs) and `vrm_get_vehicle_dess_settings`.
- `vrm_get_widget`: one validated dispatcher for VRM's dashboard widgets, with a start and end range for `Graph`.
- `vrm_find_site_id` to turn a portal id into an `idSite`.
- `location` toolset (`vrm_get_gps_track`, `vrm_get_site_location`) with `VRM_LOCATION_PRECISION` (`none` by default, `city` or `exact`).
- `admin-readonly` toolset: access tokens (never their values), groups, installation users, invites and `vrm_search_installations_by_attribute`.
- Every tool has a title, a description that states units and limits, a zod input schema, an output schema with `structuredContent`, and read-only annotations.
- Five prompts (daily health check, fault triage, energy report, fleet battery overview, Dynamic ESS explainer), four resources plus a site-card resource template (`vrm://installations/{idSite}`), and argument completion.
- Structured errors: code, HTTP status, retryable, seconds to wait, hint and the next tool to try.
- Request core: a token bucket per token matching VRM's limits, `Retry-After` handling, bounded retries with jitter, a circuit breaker per host, request coalescing, and an in-memory cache that serves stale data only when VRM fails, flagged as stale.
- Streamable HTTP transport (`MCP_TRANSPORT=http`), stateless, for both the 2026-07-28 and 2025 protocol eras, with per-request credentials (`MCP_HTTP_CREDENTIAL_MODE=per-request`).
- A stateless Cloudflare Worker that takes each caller's VRM token from a header and stores nothing ([HOSTED.md](docs/HOSTED.md)). Deploying it needs your own Cloudflare account.
- Packaging and listings: `.mcpb` manifest, MCP Registry `server.json`, `gemini-extension.json`, `glama.json`, `llms-install.md` and a Dockerfile.
- Documentation: tools, configuration and API coverage generated from the code and checked for freshness in CI; client setup for ten clients; architecture, threat model, privacy, testing and decision records.
- Tests: 100% statement, branch, function and line coverage enforced; Stryker mutation testing with a 90% gate; snapshots of every tool definition; fault injection; an error-path matrix; protocol-era and transport matrix; property tests; MCP Inspector `--strict` with zero warnings.

### Changed

- Package name: `@gimi-q/victron-vrm-mcp`, command `vrm-mcp`. The unscoped npm name `victron-vrm-mcp` belongs to another project.
- Requires Node.js 22 or newer. Built on `@modelcontextprotocol/server` 2 and zod 4.
- Inputs: `idSite` instead of `siteId` on every tool; times are Unix seconds, and values outside 2000 to 2100 are refused.
- Results: `{ data, meta }` with a compact, typed `data` instead of the raw VRM payload. Timestamps are ISO 8601 with the site's UTC offset, and the zone is named once per result.
- The 23 widget tools are now `vrm_get_widget` with a `widget` argument.
- `vrm_get_alarms` is split. It described itself as alarm history, but the endpoint it called returns the configured alarm rules; rules and history are now separate tools.
- `vrm_download_installation_data` is now `vrm_download_report` on the VRM Reports API, where VRM moved data exports.
- `vrm_download_gps_data` is now `vrm_get_gps_track` in the opt-in `location` toolset and returns points instead of KML.
- Configuration: one zod schema reads every environment variable once. An invalid value stops the server with one line that names each invalid variable.
- `.env` files are no longer loaded by the server. Put the token in the client's `env` block, or use Node's `--env-file`.
- The license is declared as MIT in `LICENSE` and `package.json`.

### Removed

- `vrm_auth_login_as_demo`: it put a session token into the model's context. Use demo mode.
- `vrm_auth_logout`: it invalidated the token as a side effect of a tool call.
- `vrm_get_custom_widget`: not part of VRM's current widget set.
- The `dotenv` dependency.
- `VRM_BASE_URL`: the VRM hosts are fixed in the code, so an environment variable can no longer send the token to another host.

### Fixed

- `vrm_get_reset_forecasts` sends the `resetType` parameter VRM requires.
- An HTTP 200 answer with `success: false` is an error, not an empty result.
- A shared GET keeps its retry back-off when the first caller cancels, and a caller whose signal is already aborted no longer waits for it.

### Security

- A tool result could contain the VRM access token when an upstream error body quoted it. The request core now redacts credentials from VRM's wording, and every tool result passes through a final redaction step.
- `VRM_ALLOWED_SITES` fails closed: requests for other sites never reach VRM, site fields are filtered at every depth and value shape, and routes that cannot be bounded to the list are refused.
- `vrm_get_widget` applies `VRM_LOCATION_PRECISION` and withholds attributes that VRM sends without metadata unless the precision is `exact`.
- The fleet attribute search accepts only a strict query grammar and returns no unfiltered counts when `VRM_ALLOWED_SITES` is set.
- Other people's names and emails are masked, and their free text is withheld, unless `VRM_EXPOSE_PII=1`.
- Text from VRM is cleaned of invisible and reordering characters before it reaches the model.
- Requests go only to the two VRM API hosts; redirects are followed only within the same origin, so the token is never sent elsewhere.
- The HTTP transport checks Host and Origin, matches the path `/mcp` exactly, refuses credentials in the query string, requires a bearer token (compared in constant time) on any non-loopback address, and rate limits per client.
- The system overview never returns the GX device's network details (IP addresses, remote support ports).

### Credits

These ideas came from community forks and pull requests. Under the [clean-room policy](docs/adr/ADR-010-clean-room.md) none of their code was merged or copied; each was re-implemented from an idea-level specification and the official VRM API documentation. Details in [ACKNOWLEDGEMENTS.md](ACKNOWLEDGEMENTS.md).

- @tdabasinskas: alarm history versus alarm rules, tool annotations with a test, and the stateless HTTP transport.
- @Bergsolar: Reports API data download and production report.
- @jsalbre: Reports API CSV parsing and the widget graph date range.
- @Loco3160: resolving `.env` independently of the working directory (later superseded by dropping `dotenv`), and staleness flags with a health-check prompt.
