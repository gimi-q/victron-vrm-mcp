# ADR-006: Site-local time and unit-suffixed fields

- Status: Accepted, 2026-12-07

## Context

VRM mixes Unix seconds and milliseconds, returns values without units, and each installation has its own IANA timezone. "Today" for a site in Sydney is not "today" in UTC. Models guess units and timezones badly.

## Decision

- Presets such as today, yesterday, last 7 days and this month resolve in the site's own timezone with `Intl` only, no date library (`src/time.ts`). Day boundaries follow the zone's rules, including 30-minute DST (Australia/Lord_Howe), 45-minute offsets (Pacific/Chatham) and DST at midnight (America/Santiago).
- Every timestamp a tool returns is one ISO 8601 string in local time with its UTC offset, second precision (`2026-12-07T13:00:00+01:00`), and each result names the IANA zone once in a `timeZone` field (a range carries it as `range.timeZone`; the installation list keeps each site's own `timezone`). Helpers: `localIsoOrNull`, `formatLocalIso`, `zoneOrUtc` in `src/time.ts`. The zone is the site's when VRM names it or the caller passes `timeZone`; otherwise UTC, written as `+00:00`. Amended 2026-12-08: this replaces the earlier `{ ts, tsLocal, tz }` objects, which cost about four times the schema size and gave the model two times to reconcile.
- Order is always by instant, never by string: two local strings in different zones, or across a DST change, do not sort as text. Code sorts by epoch before formatting, and the server instructions tell the model to compare times as instants.
- `meta.asOf` stays ISO UTC (`...Z`): it describes the server's fetch, not site data.
- Epoch inputs are classified as seconds or milliseconds by magnitude (`MS_THRESHOLD = 1e11` in `src/time.ts`) and checked against a plausible range (2000 to 2100).
- DTO number fields carry their unit as a suffix: `powerW`, `energyKwh`, `socPercent`, `voltageV`, `currentA`, `temperatureC` (`UNIT_SUFFIX` in `src/units.ts`). Non-finite numbers become `null`.
- Tool descriptions state units and limits whenever a number appears in the input or output; the description lint in `src/registry.ts` enforces it.

## Consequences

- fast-check property tests cover the DST edge cases (`src/time.test.ts`), including that formatted strings parse back to the same instant in every zone.
- `test/invariants.test.ts` fails on any output schema with `tsLocal` or `tz`, or with time fields but no `timeZone`; `test/dual-era.test.ts` checks every timestamp each tool actually returns has an explicit offset.
- Field names are longer, which costs some tokens; the token budget test keeps the total in check.
