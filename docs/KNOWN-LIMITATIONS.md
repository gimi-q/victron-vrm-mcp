# Known limitations

Things 1.0 does not do, or does only partly, on purpose or for lack of data. Each entry says what happens, why it is not fixed yet and what to do about it.

## Rate limits, breakers and cache are per process

The VRM rate limiter (a token bucket per VRM token: 200 requests, then one per 330 ms), the circuit breakers (per host, route class and token) and the response cache live in memory in one process. On the hosted Worker they live in one isolate. Two processes, or two Worker isolates, serving the same token each keep their own budget, so together they can send more than VRM allows and get 429 answers. The server honours Retry-After when that happens.

What to do: run one process per VRM token. On Cloudflare, add a rate-limiting rule in front of the Worker for a global limit.

## Too many rate-limited tokens at once: new tokens are refused

The per-token limiter and breaker tables keep at most 1,000 tokens and evict the least recently used. They never drop a token that VRM has rate limited, nor a token VRM has accepted whose bucket has not refilled or whose breaker is open, because that would reset its block or hand it a fresh burst. A token VRM never accepted (only 401, 403 or server errors so far) pins nothing, so a stream of invalid tokens cannot fill the tables. So the tables can grow past 1,000, but never past 2,000. At that cap a token the server is not yet tracking gets `rate_limited` (`local_rate_limit`, retry after 60 s) without a request to VRM. Tokens already tracked keep working. Room comes back as blocks end (at most 1 hour), drained buckets refill (about 66 s) and breakers close (open for at most 5 minutes). A caller who rotates tokens and gets each one rate limited can therefore deny service to new tokens for up to an hour. That is the cost of not letting them reset other tenants' blocks or grow memory without limit.

Two narrow gaps remain while 1,000 or more tokens are tracked. A token VRM has not yet answered with a 2xx or a 4xx other than 401 and 403 is not pinned, so a new tenant whose first requests are still in flight, or one that has only seen server errors, can be evicted and get a fresh bucket or a closed breaker. And a 429, 400 or 404 counts as accepted, so if VRM ever answered invalid tokens with one of those before checking them, those tokens would pin entries too.

What to do: in per-request or hosted mode, put a rate limit per client in front of the server.

## The HTTP rate limit runs before authentication, keyed on the client address

The HTTP transport rate limits each client by its address (the remote address on Node, `CF-Connecting-IP` on the Worker) before it checks the bearer token. Behind a reverse proxy every client has the proxy's address, so they share one budget, and unauthenticated requests can use it up for authenticated ones.

What to do: rate limit at the proxy as well, or run the server without a proxy in front of the `/mcp` endpoint.

## Fleet cursors and changing fleets

Fleet tools (`vrm_fleet_soc_overview`, `vrm_fleet_alarm_summary`) return a resume cursor bound to a fingerprint of the installation list, walked in `idSite` order. If a site is added or removed in VRM before the next page, or `VRM_ALLOWED_SITES` changes, the cursor is refused with a message saying so, rather than skipping or repeating sites.

Which sites a pass reads is decided again on every page: for the alarm summary with `details=true`, the alarmed sites the result lists (the first `limit`, most alarms first); for the SoC overview, the sites the bulk SoC search did not return. So a resume still works after alarms or the bulk search changed. A site that left the pass is skipped. A site that joined it at a position the cursor has already passed is not read on later pages: `coverage.sitesDone` stays below `coverage.sitesTotal` for it, even when `coverage.status` is `complete`. If sites both joined and left below the cursor between two pages, `sitesDone` can count a site that left in place of one that joined, so treat it as an upper bound in that case.

The alarm details pass reads the listed sites in `idSite` order, not most alarms first, so that the cursor survives changes in alarm counts. A listed site the pass did not read on this page (cut by the budget, read on an earlier page, or failed) has no `alarms` field; `[]` means the site was read and has no active alarm text.

For the SoC overview, `coverage` counts the whole fleet: sites the bulk search covered plus sites read one by one. The summary figures (`withSoc`, `low`, `minSocPercent`, `meanSocPercent`) and `sites` describe only the readings returned on that page; bulk readings come with the first page, so a resumed page summarises only the sites it read itself.

What to do: start the call again without a cursor when it is refused, or when `sitesDone` is below `sitesTotal` and you need every site.

## The cache budget counts response bytes, not heap

The cache stops at 50 MiB, counted as the size of the response bodies as received. The parsed objects take more memory than that: about 1.1 to 1.25 times, measured during the release review. On a Cloudflare Worker (128 MB per isolate) this leaves less room than the figure suggests.

What to do: if a Worker runs close to its memory limit, set the `VRM_CACHE` variable to `off` for that deployment. The byte budget is not configurable in 1.0.

## Genset energy codes are not verified

The energy summary adds the seven VRM kWh flow codes for PV, battery and grid, which were checked against the public demo account. Generator (genset) flows were not present on the demo account, so their codes are not verified and the summary leaves them out. On a site with a generator, consumption in the summary does not include what the generator supplied. The production report (`vrm_get_production_report`) does report generator yield and consumption, as the Reports API names them.

## Alarm report rows are passed on as VRM sends them

`vrm_get_alarms_report` returns the rows of the Reports API alarms report without reshaping them: the time format and field names are VRM's, not the local ISO 8601 times the other tools return. The row schema is not verified: the spec leaves it open and the demo account has no alarm rows. So rows are judged by their field names only. Below `VRM_LOCATION_PRECISION=exact`, fields whose names contain a position word (lat, lon, long, gps, coord, position, location, geo, address and similar, in any casing or with a digit suffix) are dropped at any depth, as are objects coded as a location attribute; a row coded as one keeps only its code; and latitude,longitude pairs in free text become `[position withheld]`. A few common words that contain those stems (latest, relay, translate, ventilation and similar) are kept. Unless `VRM_EXPOSE_PII=1`, the values of email and person fields (user, acknowledgedBy, technician, installer, assignee and similar, and a nested `name` unless its parent names a site, device or alarm) are masked at any depth, and so are emails anywhere in text. Field names stay readable, except emails, keys that are not shaped like a field name, and any key under a person field other than common record fields (id, name, label, phone and similar), because VRM can key a map by user. Device, site and alarm names stay. A field that carries a position or a person under a neutral name is not caught.

With `VRM_ALLOWED_SITES`, rows that name no site id are dropped (fail closed), and `hasMore` reflects the filtered page: a page that VRM filled but the allowlist thinned out can report `hasMore: false` although later pages exist.

## GPS track order with mixed KML

`vrm_get_gps_track` reads points from both `LineString` coordinates and `gx:Track` elements. If a KML file holds the same track in both forms, the points can appear twice, and the result is not re-sorted by time. The demo account sends only one form; no fixture with both exists yet.

## User search paging is not signalled

`vrm_search_user_installations` returns the first page of VRM's results. VRM's count and page fields are deliberately not passed on, because with `VRM_ALLOWED_SITES` set they would reveal how many sites exist outside the allowlist. A search that matches more sites than one page holds is cut short without saying so.

What to do: use a more specific search term, or `vrm_list_installations` for the full list.

## Live status ages are a lower bound

`vrm_get_live_status` reads PV, load and grid as VRM's 15-minute means and times each one at the end of its bucket, which is never after now. A mean covers the whole bucket, so its data can be up to 15 minutes older than `ageS` says, and a reading whose bucket started 44 minutes ago shows as 29 minutes old and not stale. SoC and battery power come from the battery monitor and are not affected.

What to do: read `ageS` as "at least this old". For an exact time per value, use `vrm_get_diagnostics`.

## VRM_TIMEOUT_MS is per attempt

`VRM_TIMEOUT_MS` bounds the network time of one attempt at a VRM request, its redirects included. Retries and the wait for a rate-limit slot come on top, so one tool call can take longer than the timeout. A slot wait longer than the timeout is not started: the call is refused at once with `rate_limited` (`local_rate_limit`) and the seconds to wait.

A 429 without a `Retry-After` header blocks the token for 2 seconds. So with `VRM_TIMEOUT_MS` below 2000 the automatic retry after such a 429 is always refused this way rather than sent; the default timeout is not affected.

## Attribute search pages under an allowlist

With `VRM_ALLOWED_SITES` set, `vrm_search_installations_by_attribute` drops the sites outside the allowlist from each page VRM returns. A page can therefore hold fewer sites than the page size asked for, or none, while a later page still holds allowed ones. Paging on reveals that sites outside the allowlist matched the query, and roughly how many, though not which.

What to do: if that matters for your deployment, leave the `admin-readonly` toolset off.

## Write tier: readings of an ambiguous spec

The write tools (ADR-012) follow the pinned VRM spec. Where it leaves room, they take the reading that writes the least, and the read-back reports a write VRM applied differently as unverified.

- `POST /installations/{idSite}/reset-forecasts`: the spec types `resetType` as a number (example `0`) without saying which number means what, while the live `GET` takes `solar` or `consumption`. The tool sends the name (`{"resetType": "solar"}`), never a guessed number: if VRM rejects it, nothing is reset. The read-back checks that the last reset time of that forecast moved.
- `POST /installations/{idSite}/dynamic-ess-settings`: the body is the whole `DynamicEssConfiguration` with eleven required fields, and the spec does not say whether fields left out are kept. The tool reads the current configuration and sends every documented field back as read, with only the changed fields replaced. Fields VRM did not send stay out; fields the spec does not document are never sent. It refuses when Dynamic ESS was never set up, or when VRM's configuration lacks a required field. Price schedules, formulas, providers and bidding zones are not editable here.
- `POST /installations/{idSite}/settings`: `alarmMonitoring` is a boolean in the request but an integer 0 to 2 in the installation list, `noDataAlarmActive` has no read, `geofence` is an untyped object, and `inverterChargerControl` and `restrictNodeRed` grant control or access. The tool edits only the name (`description`), notes, the no-data alarm delay and realtime updates, which the installation list reads back. Only the changed fields are sent.
- `POST /installations/{idSite}/favorite`: VRM has no documented read of the favourite mark, so the result is never verified (`verified: null`).
- Tags: the spec accepts any `source`. The tools add and remove only `user` tags; team, group and predefined tags belong to more people than the caller.
- `POST /installations/{idSite}/clear-alarm`: the body field is `alarmId`; the tool takes `idAlarm` from the alarm log, which is the same id there. It refuses an id that is not among the latest 1,000 log entries.

## Write tier: per process, and only where the client can ask

The hourly write cap (`VRM_WRITE_MAX_PER_HOUR`), the spent approvals and the key that signs them live in one process. Two processes with the same token have two caps, and an approval request issued by one process cannot be answered to another. A restart makes open approval requests invalid; the human is asked again on the next call.

Approval needs a client with MCP form elicitation. Over the stateless HTTP transport that means a client on the 2026-07-28 revision; 2025-era clients over HTTP cannot be asked and their writes are refused (stdio works on both). The hosted Worker never writes.

What to do: run one process per token when writes are on; use a client with elicitation support, or, knowing it is weaker, `VRM_WRITE_APPROVAL=host`.
