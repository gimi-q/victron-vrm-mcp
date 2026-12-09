# Comparison sources

Unofficial project, not affiliated with or endorsed by Victron Energy.

This page backs every cell of the comparison table in the [README](../README.md#how-it-compares). All checks were made on **2026-12-08**. Other projects change; if a cell is out of date, open an issue with the new source and it will be corrected.

What was checked, and how:

- Victron's hosted server: its public page `https://mcp.victronenergy.com/`, its OAuth protected-resource metadata, and an unauthenticated `POST /mcp` (answered with 401). Its tool list needs a Victron sign-in, so only what the page states is used.
- GitHub projects: the repository metadata (`gh api repos/<owner>/<repo>`) and the README at the default branch. For lubosstrejcek/victron-vrm-mcp, the source under `src/` at the default branch was searched for specific strings, as noted below.
- This project: the code at the commit that changed this page, `vrm-mcp tools --all`, and `npm run test:coverage`.

## Victron official MCP

Source: [mcp.victronenergy.com](https://mcp.victronenergy.com/) (the page ends with a Victron Energy copyright line).

| Row                     | Cell                                   | Evidence                                                                                                                                                                                                     |
| ----------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Run by                  | Victron Energy (hosted)                | The page is served from a victronenergy.com host and ends with a Victron Energy copyright line.                                                                                                              |
| Data                    | VRM cloud                              | "Connect Claude, ChatGPT, Cursor, VS Code or Claude Code to your VRM installations".                                                                                                                         |
| Transport               | Streamable HTTP                        | Server URL `https://mcp.victronenergy.com/mcp`; for stdio-only clients the page says to "connect through mcp-remote".                                                                                        |
| Sign-in                 | Victron account (OAuth 2.1)            | "OAuth 2.1 with PKCE. There is no long-lived token to create, copy or keep". `/.well-known/oauth-protected-resource` lists scopes `vrm:read` and `vrm:write`.                                                |
| Changes your system     | 2 write tools, only with write consent | The tool table marks `add_site` and `clear_alarm` as Write. "When you connect, you choose between read-only and read and write."                                                                             |
| Tools                   | 11                                     | The page's tool table: add_site, list_installations, search_installations, get_system_overview, get_live_status, get_energy_stats, get_alarm_log, clear_alarm, get_dess_schedule, get_data_log, export_data. |
| Alarm and fault history | Yes                                    | `get_alarm_log`: "Lists recent alarms, warnings and faults with their device and start and clear times".                                                                                                     |
| Data export             | Yes, as a link or by email             | `export_data`: "For up to a day you get a download link that works for 15 minutes; longer ranges, up to a year, arrive by email."                                                                            |
| Prompts and resources   | Not listed on its page                 | The page lists tools only. Whether the server offers prompts or resources cannot be seen without signing in.                                                                                                 |
| Source                  | Not published                          | No source repository is linked from the page, and a GitHub search for Victron MCP repositories (2026-12-07) found none from Victron.                                                                         |

Also from the page, and the main reason to choose it: it is listed in the Claude and ChatGPT connector directories, and it offers a Dynamic ESS hourly plan (`get_dess_schedule`: "target state of charge, buy and sell prices"), which this project does not have. This project's `vrm_get_dynamic_ess` returns the scheduler inputs and `vrm_get_dynamic_ess_settings` the configuration and prices, not the planned schedule.

## lubosstrejcek/victron-vrm-mcp

Sources: [repository](https://github.com/lubosstrejcek/victron-vrm-mcp) (MIT, last push 2026-12-05) and its [README](https://github.com/lubosstrejcek/victron-vrm-mcp#readme).

| Row                     | Cell                               | Evidence                                                                                                                                                                          |
| ----------------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run by                  | You                                | README: self-hosted Node server, with a Cloudflare Worker entry (`src/worker.ts`, `wrangler.toml`).                                                                               |
| Data                    | VRM cloud                          | README: "MCP server for Victron Energy's VRM cloud API".                                                                                                                          |
| Transport               | Streamable HTTP                    | README: "Exposes 53 VRM tools over Streamable HTTP"; its own comparison lists stdio only for its sibling package.                                                                 |
| Sign-in                 | VRM access token in a header       | README: "`Authorization: Bearer <vrm-token>` ... Required. The VRM token to forward."                                                                                             |
| Changes your system     | 24 write tools, each confirm-gated | README: "24 destructive tools, all `confirm`-gated".                                                                                                                              |
| Tools                   | 53                                 | README: "53 tools covering 88+ VRM operations".                                                                                                                                   |
| Alarm and fault history | No                                 | A search of `src/` for `alarm-log` (the VRM fault-history route) finds nothing.                                                                                                   |
| Data export             | No                                 | A search of `src/` for `vrm-reports-api`, `production-report` and `/download` finds nothing; VRM moved exports to the Reports API.                                                |
| Prompts and resources   | None registered                    | A search of `src/` for `registerPrompt` and `registerResource` finds nothing. The README's "Resources" table lists a bundled OpenAPI file in the repository, not an MCP resource. |
| Source                  | MIT                                | GitHub license metadata: MIT.                                                                                                                                                     |

Its README also states 506 tests (415 offline, 91 live against the demo account) and CI coverage thresholds of 80% lines and 72% branches.

## Local GX servers

These talk to the GX device on your network instead of the VRM cloud.

| Project                                                                         | License, last push | Tools                                                     | Transport                   | Writes                                                                                    | Source                                                            |
| ------------------------------------------------------------------------------- | ------------------ | --------------------------------------------------------- | --------------------------- | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| [lubosstrejcek/victron-tcp](https://github.com/lubosstrejcek/victron-tcp)       | MIT, 2026-11-02    | 32, plus 23 prompts and 2 resources                       | stdio                       | None ("Read-only today")                                                                  | README: "32 tools \| 23 prompts \| 2 resources \| 900+ registers" |
| [GlassOnTin/victron-cerbo-mcp](https://github.com/GlassOnTin/victron-cerbo-mcp) | MIT, 2026-11-27    | 22 (count of `@mcp.tool` in its source)                   | stdio, SSE, Streamable HTTP | 9 write tools behind `VICTRON_READ_ONLY=true` by default                                  | README "Status" table                                             |
| [4alvit/mcp-venus-os](https://github.com/4alvit/mcp-venus-os)                   | MIT, 2026-12-07    | About 20, registered only when the device has the service | stdio or Streamable HTTP    | Inverter mode, charge current and SoC limit, with `SAFETY_ENABLE_WRITES=false` by default | README "Available Tools" and configuration sections               |

The table cells "About 20 to 32" tools, "stdio; some also HTTP", "None on the LAN, or MQTT password" and "Some do (setpoints, modes, relays), off by default" summarise these three rows. The GlassOnTin tool count is a count of `@mcp.tool` decorators in its source, made on 2026-12-07; its README does not state a total. The 4alvit count is from the same day's reading of its README (about 11 core tools plus groups that depend on the device).

## This project

| Row                     | Cell                                        | Evidence                                                                                                                      |
| ----------------------- | ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Data                    | VRM cloud and Reports APIs                  | [API coverage](API-COVERAGE.md), generated from the pinned specifications.                                                    |
| Transport               | stdio, Streamable HTTP                      | [HTTP and hosted Worker](HOSTED.md).                                                                                          |
| Changes your system     | Never                                       | [ADR-004](adr/ADR-004-read-only.md); the registry refuses to expose a tool whose annotations do not say `readOnlyHint: true`. |
| Tools                   | 34                                          | [Tools](TOOLS.md), generated from the registry.                                                                               |
| Alarm and fault history | Yes                                         | `vrm_get_alarm_log` and, across sites, `vrm_get_alarms_report`.                                                               |
| Data export             | Yes, parsed or as a file                    | `vrm_download_report`: CSV parsed into columns, or XLSX as an embedded file.                                                  |
| Prompts and resources   | Up to 5 prompts, 4 resources and 1 template | `src/mcp/prompts.ts` and `src/mcp/resources.ts` (four reference resources and the per-site card template).                    |
| Source                  | MIT                                         | [LICENSE](../LICENSE).                                                                                                        |
