# ADR-005: Privacy by default

- Status: Accepted, 2026-12-07

## Context

VRM responses contain personal data: email addresses and names of other users of a site, invite lists, and the GPS position of installations (often a home address, or a moving vehicle). Everything a tool returns enters the model's context and possibly the AI provider's logs.

## Decision

- The `location` toolset (GPS tracks, site position) is opt-in; `VRM_TOOLSETS=all` does not enable it (`src/toolsets.ts`).
- `VRM_LOCATION_PRECISION` is `none` (default), `city` or `exact` (`src/config.ts`).
- Emails and names of people are masked unless `VRM_EXPOSE_PII=1` (`maskEmail`, `emailOrMasked` in `src/dto/pii.ts`).
- The `admin-readonly` toolset (site users, invites, access token metadata) is opt-in. Token values are never returned; VRM does not return them either.
- No disk persistence and no telemetry. The cache is in memory, keyed by a SHA-256 of the token (`src/vrm/cache.ts`).
- Logs go to stderr and redact secrets (`src/log.ts`).
- `docs/PRIVACY.md` documents the data flow.

## Consequences

- Some questions ("where is my boat") need explicit opt-in.
- Each tool's tests assert that its default output masks personal data (`docs/CONTRIBUTING-TOOLS.md`, step 6).
