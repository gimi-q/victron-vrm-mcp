# Privacy

`@gimi-q/victron-vrm-mcp` is an unofficial project, not affiliated with or endorsed by Victron Energy. It is software you run yourself; the project operates no service and receives no data from you.

## Data flow

```mermaid
flowchart LR
  client["Your MCP client and its AI model"] <-->|"tool calls and results (stdio or HTTP)"| server["vrm-mcp on your machine"]
  server <-->|"HTTPS with your access token"| vrm["vrmapi.victronenergy.com"]
  server <-->|HTTPS| reports["vrm-reports-api.victronenergy.com"]
  server -->|"redacted logs"| stderr["stderr"]
```

1. Your MCP client calls a tool. The arguments (for example a site id and a date range) come from the AI model.
2. The server sends requests to the two VRM hosts above, and only to them, with your access token in the `X-Authorization` header. No other host is contacted.
3. VRM answers. The server reduces the answer to the fields the tool needs, masks personal data by default, removes hidden characters, and returns the result to your client.
4. Your client passes the result to its AI model. From that point the AI provider's privacy terms apply, not ours.

## What is stored

- Nothing on disk by default. The server writes a file only when you set `VRM_AUDIT_LOG` with the write tier on: one JSON line per write decision (tool, site id, outcome, the changed fields with their old and new values, which can include a site name or notes you changed). The file is created readable by you only; an existing file that group or others can read, a symlink, or anything but a regular file is refused at startup.
- In memory only, for the life of the process: a response cache keyed by a SHA-256 hash of the token plus the request, with per-route lifetimes of up to 30 minutes (some routes are never cached), kept for up to 6 more hours only to answer when VRM is unreachable, then removed at the next cache use (`src/vrm/cache.ts`, `src/vrm/routes.ts`). `VRM_CACHE=0` turns caching off.
- Logs go to stderr as JSON lines. Tokens and other secrets are redacted (`src/log.ts`). Where stderr ends up depends on your MCP client. With the write tier on (ADR-012), each write decision adds an audit line there with the same content as above.
- No telemetry, analytics or crash reporting.

## Personal data

- Emails and names of other people (for example users of a shared site) are masked unless you set `VRM_EXPOSE_PII=1` (`src/dto/pii.ts`).
- Location: the `location` toolset (GPS tracks, site position) is off unless you name it in `VRM_TOOLSETS`; `VRM_TOOLSETS=all` does not include it. `VRM_LOCATION_PRECISION` controls coordinates in other results: `none` (default), `city` or `exact`. It applies to every tool that returns VRM data attributes (diagnostics, widgets, stats, overall stats, alarm rules, the fleet attribute search, and the columns of a `vrm_download_report` CSV): GPS values are withheld at `none` and counted in the result, latitude and longitude are rounded to 2 decimals at `city` (altitude, speed and course stay hidden, and so do sums of coordinates such as a stats total), a value or alarm rule whose attribute VRM did not identify is withheld below `exact`, and the stats tools refuse location `attributeCodes` below `exact`. A `type=log` report as xlsx or xls is refused below `exact`, because the file cannot be filtered. Alarm report rows drop fields named for a position below `exact` and mask people unless `VRM_EXPOSE_PII=1`.
- The `admin-readonly` toolset (site users, invites, access token metadata) is also opt-in. Token values are never returned.
- `VRM_ALLOWED_SITES` limits the server to the installations you list.

See [CONFIGURATION.md](CONFIGURATION.md) for every setting and [adr/ADR-005-privacy-by-default.md](adr/ADR-005-privacy-by-default.md) for the reasoning.

## Demo mode

With `--demo` or `VRM_DEMO=1` the server uses Victron's public demo account instead of your token. Results are labelled `meta.demo: true`.

## Victron's processing

Your VRM data is held and processed by Victron Energy under its own privacy policy: <https://www.victronenergy.com/privacy-policy>. This project does not change what Victron collects.

## Contact

Privacy questions or concerns: open an issue, or report privately through <https://github.com/gimi-q/victron-vrm-mcp/security/advisories/new> if it involves exposed personal data.
