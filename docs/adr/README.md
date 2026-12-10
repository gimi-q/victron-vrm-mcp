# Architecture decision records

Each record states the context, the decision and its consequences. A record is never edited to change its decision; a later record supersedes it.

| ADR                                      | Title                                                 | Status                                          |
| ---------------------------------------- | ----------------------------------------------------- | ----------------------------------------------- |
| [ADR-001](ADR-001-sdk.md)                | MCP SDK v2 (`@modelcontextprotocol/server`) and zod 4 | Accepted                                        |
| [ADR-002](ADR-002-runtime.md)            | Node.js 22 or newer, tested on 22 and 24              | Accepted                                        |
| [ADR-003](ADR-003-naming.md)             | Package, binary and registry names                    | Accepted                                        |
| [ADR-004](ADR-004-read-only.md)          | Read-only v1.0                                        | Accepted; read-only by default since ADR-012    |
| [ADR-005](ADR-005-privacy-by-default.md) | Privacy by default                                    | Accepted                                        |
| [ADR-006](ADR-006-time-and-units.md)     | Site-local time and unit-suffixed fields              | Accepted                                        |
| [ADR-007](ADR-007-versioning.md)         | SemVer over the tool contract                         | Accepted                                        |
| [ADR-008](ADR-008-rest-only.md)          | REST only in v1; MQTT on the roadmap                  | Accepted                                        |
| [ADR-009](ADR-009-accounts.md)           | Accounts and credential modes                         | Accepted                                        |
| [ADR-010](ADR-010-clean-room.md)         | Clean-room provenance and credits                     | Accepted                                        |
| [ADR-011](ADR-011-oauth-pattern-b.md)    | OAuth "Pattern B" for directory listings              | Proposed, blocked on authorization from Victron |
| [ADR-012](ADR-012-write-tier.md)         | Opt-in write tier with human approval                 | Accepted                                        |

This project is unofficial and not affiliated with or endorsed by Victron Energy.
