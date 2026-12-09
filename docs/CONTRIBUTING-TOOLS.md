# Adding a tool

This is the recipe every tool follows. The worked example is `vrm_get_user_me`:

| Layer    | Exemplar file                                                                         | What goes there                                                      |
| -------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Endpoint | `src/vrm/endpoints/users.ts`                                                          | One function per VRM operation, validating the raw response with zod |
| DTO      | `src/dto/users.ts`                                                                    | The output schema and a pure mapping function from the VRM response  |
| Tool     | `src/tools/users.ts`                                                                  | A declarative `defineTool(...)` plus `register(host)`                |
| Tests    | `src/vrm/endpoints/users.test.ts`, `src/dto/users.test.ts`, `src/tools/users.test.ts` | Endpoint, mapping and contract tests                                 |
| Fixture  | `test/fixtures/users/me.json`                                                         | A real or spec response with provenance                              |
| Snapshot | `test/__toolsnaps__/vrm_get_user_me.json`                                             | The listed definition, generated                                     |

## Rules that are enforced

`registerVrmTool` rejects a tool at startup, and `test/invariants.test.ts` fails, unless:

- The name is `vrm_` plus lower snake_case (and SEP-986: 1-128 chars of `A-Za-z0-9_.-`), unique.
- The title is non-empty and at most 80 characters.
- The description passes `DESCRIPTION_RULES` in `src/registry.ts`: at least 80 and at most 1024 characters; the first word is a purpose verb (`Get`, `List`, `Search`, `Find`, `Check`, `Show`, `Summarise`, `Download`, ...); when any input or output field is a number it states units or limits (Unix seconds, W, kWh, `%`, "max 100", "integer id"); no placeholders; ASCII dashes and quotes only.
- `input` is a strict zod object (`z.strictObject({...})`) and every property has a `.describe(...)`.
- `output` is a zod object. The registry wraps it as `{ data: <your output>, meta: { demo, asOf, stale, cached } }`; do not add your own `meta`.
- `toolset` is one of `src/toolsets.ts`.
- Annotations default to read-only (`readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true`). v1.0 ships read-only tools only; read-only mode drops any tool that is not `readOnlyHint: true`.

Other gates:

- 100% statement, branch, function and line coverage. Coverage-ignore pragmas and `.skip` / `.only` / `skipIf` are banned by `test/hygiene.test.ts`.
- Stryker mutation score of at least 90% on `src/vrm/endpoints` and `src/dto` (tool files are declarative and pinned by toolsnaps instead).
- `src/vrm`, `src/tools`, `src/dto` and `src/sanitize.ts` stay runtime-agnostic: no `node:` imports, no `process` or `Buffer` (dependency-cruiser and ESLint enforce this).
- Every `.ts` file is plain ASCII. Write non-ASCII characters as `\u` escapes.
- `tools/list` token budget: the default toolsets stay within 6,500 tokens and all toolsets within 20,000 (`test/token-budget.test.ts`).

## Step by step

### 1. Endpoint

In `src/vrm/endpoints/<domain>.ts`, add a zod schema for the VRM response and a function that calls `vrm.getJson`. Use a route from `src/vrm/routes.ts`. That allowlist holds only the operations some tool calls (`test/routes-used.test.ts` fails on an unused route), so a new tool may need its route added there: method, host, path, cache TTL and site policy, from the official VRM API spec. Pass the caller's `signal`.

```ts
export const UsersMeResponse = z.object({
  success: z.literal(true),
  user: z.object({ id: z.int().positive(), name: z.string(), email: z.string().nullish() })
});

export function getMe(vrm: VrmClient, signal?: AbortSignal) {
  return vrm.getJson({ route: "users.me", signal }, UsersMeResponse);
}
```

- Keep schemas open to new fields (plain `z.object`, not strict); VRM adds fields over time.
- Path parameters go in `params` (validated and encoded by the core); query parameters in `query`; array parameters use the `name[]` key with an array value.
- Do not catch errors here. The core throws a `VrmError` with the right code (`auth`, `forbidden`, `not_found`, `rate_limited`, `upstream_unavailable`, `timeout`, ...), and the registry turns it into the error contract.
- One exception: when VRM reports a normal empty state as `success:false` (alarm-log answers `error_code: "no_results_found"`; dynamic-ess-settings answers "No settings found for this site"), catch exactly that error with a named predicate (`isNoResults`, `isNoDessSettings`), return the empty value, and rethrow everything else. Test both the match and the near misses.
- Site ids may only travel where the route's `sites` policy declares them; anything else is rejected, and `VRM_ALLOWED_SITES` is enforced for you.
- VRM is written in PHP and serialises an empty object as `[]`. Where a field is a map, accept both (see `phpRecord` in `src/vrm/endpoints/widgets.ts`).
- Non-JSON responses (gps-download sends KML) use `vrm.request({ ..., responseType: "text" })` and check the body yourself: the core does not look for `success: false` in text bodies (see `src/vrm/endpoints/location.ts`).

### 2. DTO

In `src/dto/<domain>.ts`, define what the model sees: compact, typed, units in field names (`powerW`, `energyKwh`, `socPercent`, `voltageV`, `temperatureC`), times as one local ISO 8601 string with offset from `localIsoOrNull()` or `formatLocalIso()` in `src/time.ts` and the zone named once per result in a `timeZone` field (ADR-006; `test/invariants.test.ts` and `test/dual-era.test.ts` enforce it), nullable instead of missing. Write a pure function from the endpoint response to the DTO.

- Personal data: use `emailOrMasked()` and `nameOrMasked()` from `src/dto/pii.ts`; names and emails of other people are masked unless `VRM_EXPOSE_PII=1`. Free text written by another person (an invite message) goes through `textOrWithheld()`. Location follows `VRM_LOCATION_PRECISION` (none by default): a DTO that maps VRM data attributes must classify each one with `locationAttributeKind()` from `src/dto/location.ts` and apply `locationAction()` (drop at none, round latitude and longitude at city, keep at exact), and report how many it withheld. `test/location-guard.test.ts` feeds a position to every such tool and fails for a DTO module that maps attributes without importing the classifier; add a new tool to its inventory.
- Secrets and network details (invite keys, token values, IP addresses) are dropped by not declaring them in the endpoint schema: zod strips undeclared keys, so they never reach the DTO. Add a test that feeds them in and checks they are gone.
- Output schemas count towards the `tools/list` token budget (see step 7). Keep them flat: one list with a `kind` enum is cheaper than several parallel lists, and a `.describe()` on an output field is only worth it when the name does not say enough.
- Every string is sanitised by the registry (`sanitizeDeep`). Cap long free text yourself with `sanitizeText(value, { maxLength })` if it has a natural limit.
- The sanitiser cuts every string at 2,000 characters (`DEFAULT_MAX_LENGTH`), so never put file contents in the DTO. Return `withAttachments(dto, [{ uri, mimeType, bytes }])` from `src/registry-attachments.ts`: each file goes out as an embedded resource block after the text block, outside `structuredContent` and the sanitiser, and its base64 size counts against `VRM_MAX_OUTPUT_BYTES`. The DTO describes the file (name, MIME type, size, uri); uris are plain `scheme://site/name` (no query, fragment or credentials). Example: `toDownloadResult` in `src/dto/reports.ts`.
- Shared time-range rules live in `src/dto/stats.ts`: `checkRangeInput` (preset or start/end, Unix seconds, millisecond guard), `resolveRange` (presets in the site's zone) and `toRangeDto`. `resolveSiteTimeZone` in `src/vrm/endpoints/stats.ts` finds a site's zone, falling back to UTC.
- Use `finiteOrNull`, `round` and the other helpers in `src/units.ts`; use `resolvePreset` in `src/time.ts` for "today" or "last month" in the site's own timezone.
- When the VRM response does not carry the site's timezone (alarm-log, diagnostics), take an optional `timeZone` input (`TimeZoneInput` in `src/dto/vrm-fields.ts`) and default to UTC. Epoch inputs go through `vrmSeconds` / `vrmWindow` there, which accept seconds or milliseconds and refuse values outside 2000 to 2100.

### 3. Tool

In `src/tools/<domain>.ts`:

```ts
export const getUserMe = defineTool({
  name: "vrm_get_user_me",
  title: "Get my VRM account",
  toolset: "core",
  description:
    "Get the VRM account that owns the configured access token: ... Ids are integers; one VRM request, cached for up to 5 minutes.",
  input: z.strictObject({}),
  output: UserMeDto,
  handler: async (_args, ctx) => toUserMeDto((await getMe(ctx.vrm, ctx.signal)).data, ctx.config)
});

export function register(host: ToolHost): void {
  registerVrmTool(host, getUserMe);
}
```

- The handler gets `ctx.vrm` (a per-call client that records provenance for `meta`), `ctx.config` (`exposePii`, `locationPrecision`, `maxOutputBytes`), `ctx.signal`, `ctx.logger` and `ctx.now()`.
- `ctx.progress(done, total, message)` sends MCP progress notifications; it is undefined when the client did not ask for progress, so call it as `ctx.progress?.(...)`. Use it for calls that read many sites.
- Composite tools (toolset `composites`) combine existing endpoint functions and never call `vrm.getJson` with their own schema. When one source fails with `forbidden`, `not_found`, `api_error`, `invalid_response`, `upstream_unavailable` or `timeout`, return the rest with a note (`settle()` in `src/dto/composites.ts`); `auth`, `site_not_allowed`, `rate_limited` and cancellation fail the call.
- Tools that read one thing per site go through the fleet engine (`src/fleet`): `runPool` gives bounded concurrency on the shared rate limiter, a time budget, a resume cursor (`src/fleet/cursor.ts`) and progress; try a bulk endpoint first (see `src/fleet/run.ts`).
- Keep the file declarative. Logic belongs in the endpoint and DTO modules, which are mutation-tested.
- `errorHints` can override the hint or suggested next tool per error code, for example `{ output_too_large: { hint: "Use detail=summary." } }`.
- Do not edit `src/tools/index.ts`; your domain's `register` is already wired.
- A tool that reports on the server itself (for example `vrm_capabilities`) is built inside `register(host)` so its handler can read `host.enabled`, `host.queued` and `host.deps`; see `capabilitiesTool` in `src/tools/users.ts`. Put any logic it needs in the DTO module so it is mutation-tested.

### 4. Renamed or replaced pre-1.0 tools

Every pre-1.0 tool has been rewritten on the new core and the strangler adapter (`src/legacy/`) is gone. Keep a tool's name when its behaviour stays compatible; otherwise note the rename for `MIGRATION.md`.

### 5. Fixture

Add `test/fixtures/<domain>/<name>.json`:

```json
{
  "provenance": { "kind": "demo-live", "source": "GET .../users/me with the demo token", "capturedAt": "2026-12-07" },
  "status": 200,
  "body": { "...": "the VRM response body" }
}
```

A text body (CSV) is stored as a JSON string; a binary body as base64 with a `notes` entry that says so. `kind` is `demo-live` (public demo account), `spec-example` (official OpenAPI example) or `user-scrubbed` (a real site with every identifier replaced; add `scrubbedBy`). Never commit a token, an email or a location from a real user.

The demo account gets HTTP 403 on many admin routes (tags, installation users, groups, access tokens, data-attribute search). For those, build a `spec-example` from the spec's property examples and say in `notes` which values are invented. Error fixtures carry their `status`; pass it as `{ status: fixture.status ?? 200, json: fixture.body }`.

### 6. Tests

Copy `src/tools/users.test.ts`. At minimum:

- Contract: script the fake VRM with the fixture, call the tool through a real MCP client (`connectHttp(testServer().factory, "modern")`), check `assertMatchesOutputSchema(tool, result.structuredContent)` and the exact DTO.
- Errors: one VRM failure (for example 403 or 404) mapped to the right `error.code`.
- Privacy: the default DTO masks personal data; `fake.assertNoTokenLeak(result)`.
- Endpoint: the exact method, path and query sent (`fake.requests`), and `invalid_response` on a wrong shape.
- DTO: edge cases (missing fields, nulls, units, DST days if times are involved).

Test helpers: `test/support/fake-vrm.ts` (scriptable fake VRM and Reports API), `test/support/server.ts` (the real server factory wired to the fake), `test/support/clients.ts` (modern and legacy clients over HTTP and stdio), `test/support/contract.ts` (Ajv 2020-12), `test/support/fixtures.ts`, `test/support/clock.ts`.

### 7. Snapshots, budget and generated docs

```sh
UPDATE_TOOLSNAPS=1 npm test   # records test/__toolsnaps__/<tool>.json and the token figures
git diff test/__toolsnaps__   # review: this is the public contract of the tool
npm run docs:generate         # rewrites docs/API-COVERAGE.md and docs/CONFIGURATION.md
git diff docs/API-COVERAGE.md # review: the operations your tool now covers
```

`docs/API-COVERAGE.md` finds the VRM operations of each tool by following its handler through the code (`scripts/lib/tool-routes.ts`). Name routes with string literals (`route: "installations.stats"`) or string constants; a route id kept in an array or object lookup table is not followed, and the tool is then listed under "Tools with no detected VRM operation".

### 8. Before committing

```sh
npm run typecheck && npm run lint && npm run test:coverage
npx stryker run --mutate "src/vrm/endpoints/<domain>.ts,src/dto/<domain>.ts"
```

Commit messages follow Conventional Commits (`feat(stats): ...`), checked by commitlint.
