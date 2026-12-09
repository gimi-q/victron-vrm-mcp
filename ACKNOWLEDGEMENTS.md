# Acknowledgements

This is an unofficial project, not affiliated with or endorsed by Victron Energy.

## Ideas from the community

The following ideas came from community pull requests and forks. Under the clean-room policy ([ADR-010](docs/adr/ADR-010-clean-room.md)) none of their code was merged or copied. The maintainer wrote an idea-level specification for each, and it was implemented from that specification and the official VRM API documentation.

| Idea                                                                                                                                                        | Credit               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| Alarm history: use `GET /installations/{idSite}/alarm-log` for fault events, newest first with paging, and describe `/alarms` as the configured alarm rules | @tdabasinskas        |
| Tool annotations (read-only, non-destructive, idempotent, open-world) on every read tool, with a test that checks them                                      | @tdabasinskas        |
| VRM Reports API: data download, production report and parsing of its multi-row-header CSV (blank cells as null, timezone extraction), with the host pinned  | @Bergsolar, @jsalbre |
| Start and end range parameters for the widget graph                                                                                                         | @jsalbre             |
| Resolving `.env` relative to the package instead of the working directory (later superseded: `dotenv` was dropped in favour of Node's `--env-file`)         | @Loco3160            |
| A staleness flag on live readings and a health-check prompt                                                                                                 | @Loco3160            |
| A stateless Streamable HTTP transport (re-implemented with additional hardening)                                                                            | @tdabasinskas        |

## Others

- Victron Energy, for publishing the VRM API documentation and the public demo account that the tests and demo mode use.
- The Model Context Protocol maintainers, for the specification, the TypeScript SDK and the Inspector.
