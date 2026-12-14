# Testing

This page describes the gates and test suites of the 1.0 code. Live checks use only the public Victron demo account. This is an unofficial project, not affiliated with or endorsed by Victron Energy.

## Gates

| Gate               | Command                                                                | Threshold                                                                                    |
| ------------------ | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Type check         | `npm run typecheck`                                                    | `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, no errors                |
| Lint               | `npm run lint`                                                         | ESLint `strictTypeChecked` with 0 warnings, Prettier, dependency-cruiser, knip, markdownlint |
| Tests and coverage | `npm run test:coverage`                                                | 100% statements, branches, functions and lines (`vitest.config.ts`)                          |
| Mutation           | `npm run test:mutation` (full) or `npx stryker run --mutate "<files>"` | Break below 90% (`stryker.config.mjs`)                                                       |
| MCP Inspector      | `npm run inspect`                                                      | `tools/list --strict` exits 0 with 0 warnings                                                |
| Commit messages    | `npm run lint:commits`                                                 | Conventional Commits                                                                         |

Thresholds and budgets are never lowered. A gap is closed with more tests.

## Suites

Unit tests sit next to the code (`src/**/*.test.ts`); cross-cutting suites are in `test/`.

| Suite                                            | What it proves                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/vrm/http.test.ts`                           | The request core: pinned hosts, path injection regression, site allowlist on every route, the full error taxonomy (401, 403, 404, 429 with Retry-After in seconds and HTTP-date, 5xx, HTML 200, invalid JSON, `success:false`, deprecated), retries, timeouts, cancellation, redirects, size caps.                                                                          |
| `src/vrm/*.test.ts`                              | Limiter, cache (TTL, singleflight, stale-on-error, byte budgets), breaker, retry parsing, routes, site filtering, provenance.                                                                                                                                                                                                                                               |
| `src/registry.test.ts`                           | Registration rules (names, title, description lint, strict described inputs), deterministic order, toolset and read-only selection, the error contract, output budget, input validation errors.                                                                                                                                                                             |
| `src/sanitize.test.ts`, `src/time.test.ts`       | fast-check properties: sanitising is idempotent and removes every forbidden code point; time presets across DST and unusual offsets (Lord_Howe, Chatham, Santiago).                                                                                                                                                                                                         |
| `src/tools/*.test.ts`                            | Per tool: contract test of `structuredContent` against the listed output schema on a fixture, error paths, privacy (masked PII, no token leak), endpoint requests.                                                                                                                                                                                                          |
| `test/invariants.test.ts`                        | Every tool: valid definition, unique SEP-986 name, truthful annotations (read tools read-only; write tools `readOnlyHint: false` with their destructive and idempotent hints), no write tool listed while `VRM_WRITE` is off, known toolset, deterministic `tools/list`, portable schemas; a handler's context has no writer and its client refuses write routes (ADR-012). |
| `test/toolsnaps.test.ts`                         | Snapshot of every listed tool definition in `test/__toolsnaps__/`. Re-record with `UPDATE_TOOLSNAPS=1 npm test` and review the diff; it is the public contract (ADR-007).                                                                                                                                                                                                   |
| `test/token-budget.test.ts`                      | `tools/list` size: default toolsets within 6,500 tokens, all read toolsets within 20,000, the `write` toolset (listed only with `VRM_WRITE`) within its own 6,500; figures recorded in `test/__toolsnaps__/_token-budget.json`.                                                                                                                                             |
| `test/dual-era.test.ts`                          | Modern (2026-07-28) and legacy (2025-11-25, 2025-06-18) protocol eras over HTTP and stdio: negotiation, then every registered tool called once per era and transport with `structuredContent` validated by Ajv against the listed output schema.                                                                                                                            |
| `test/write-dual-era.test.ts`                    | Every write tool on every era and transport, approved by a scripted human: sent once and read back where the client can be asked (modern HTTP, both eras on stdio), refused with `approval_required` and nothing sent on legacy HTTP.                                                                                                                                       |
| `src/tools/write.test.ts`, `src/write/*.test.ts` | The write gate: one contract test per write tool, and the fault matrix (accept, decline, cancel, unticked, malformed, lapsed, client without elicitation, host approval, dry run, site outside `VRM_WRITE_SITES`, 403, 429 and 5xx without retry, read-back mismatch, hourly cap, cache invalidation, audit lines without a token, replayed or forged approval state).      |
| `test/write-gate-source.test.ts`                 | Source scan: only `src/write/gate.ts` calls `executeWrite`, only the route table and `src/write` name a write route, only the gate reads the writer. Not run under Stryker (it reads the sources as text).                                                                                                                                                                  |
| `test/error-matrix.test.ts`                      | Every registered tool against 15 failures (401, 403, 404, 422, 429 with Retry-After in seconds and HTTP-date, 500, 502 HTML, 200 HTML, `success:false`, truncated JSON, reset mid-body, timeout, slow-loris body, cross-host 302): error code, retryable, retryAfterSeconds, hint, and no token in the result or logs, even when the failing body quotes it.                |
| `test/fault-injection.test.ts`                   | The request core over real sockets and Node's fetch: reset mid-body, one-byte chunks with split UTF-8, invalid UTF-8, a gzip bomb, oversized bodies with and without Content-Length, slow loris, refused connections, cross-origin and same-origin redirects, HTML instead of a file download.                                                                              |
| `test/e2e/stdio.test.ts`                         | The built `dist/bin.js` as a child process: boots without a token, stdout carries only JSON-RPC, one-line config errors, Inspector `--strict` with every toolset enabled.                                                                                                                                                                                                   |
| `test/hygiene.test.ts`                           | No coverage-ignore pragmas; no skipped, focused or conditional tests (including `it.concurrent.skip` and `.each(...).only`); `process.env` only in `src/config.ts`; ASCII-only TypeScript; no Node built-ins in the portable core; every module has its own test file; every tool has a toolsnap and a contract test.                                                       |
| `test/fail-closed.test.ts`                       | Scans security filters (`src/vrm/sites.ts`) for pass-through returns.                                                                                                                                                                                                                                                                                                       |
| `test/package-contents.test.ts`                  | The `files` allowlist: `npm pack` over decoys of every kind of repository file ships exactly `dist`, the TypeScript source its maps point at, the licence and the readme; never tests, snapshots, fixtures, specs, `.env` files or release artefacts.                                                                                                                       |
| `test/packaging.test.ts`                         | Package metadata agrees across package.json, server.json, manifest.json, gemini-extension.json and the Dockerfile; server.json validates against the pinned registry schema; `.mcpbignore` keeps every repository root entry out of the bundle except what it runs from.                                                                                                    |
| `test/source-text.test.ts`                       | The env-schema extractor and the configuration page generator applied to the real `src/config.ts`.                                                                                                                                                                                                                                                                          |
| `test/evals/evals.test.ts`                       | Offline tool-selection evals (see [Evals](#evals)).                                                                                                                                                                                                                                                                                                                         |
| `test/support/harness.test.ts`                   | The test harness itself: fake VRM, fixture loader, manual clock.                                                                                                                                                                                                                                                                                                            |

Test helpers (`test/support/`): a scriptable fake VRM and Reports API (`fake-vrm.ts`, including `assertNoTokenLeak`), the real server factory wired to it (`server.ts`), modern and legacy MCP clients over HTTP and stdio (`clients.ts`), Ajv 2020-12 contract checks (`contract.ts`), fixtures with provenance (`fixtures.ts`) and a manual clock (`clock.ts`).

## Fixtures

Each fixture in `test/fixtures/<domain>/<name>.json` carries a `provenance` block validated by `test/support/fixtures.ts`:

- `demo-live`: captured from the public VRM demo account.
- `spec-example`: copied from the official OpenAPI example.
- `user-scrubbed`: from a real installation with every identifier replaced; must name who scrubbed it (`scrubbedBy`).

Never commit a token, an email or a location of a real user.

## Mutation testing

Stryker mutates `src/` and `scripts/` except `src/bin.ts`, `scripts/widget-canary.ts` (one-line shims, also outside coverage) and the declarative `src/tools/` files (their literals are pinned by toolsnaps). It runs on `vitest.mutation.config.ts`, which leaves out the child-process e2e suite and the checks that read source files as text (hygiene, generated docs, `test/source-text.test.ts`, `test/packaging.test.ts`, `test/routes-used.test.ts`, `test/write-gate-source.test.ts`): in the Stryker sandbox those files are the instrumented copies. Use `npm run test:mutation:incremental` locally; CI runs it incrementally on pull requests and in full nightly.

Mutation score: **96.40%**, 2026-12-10: a full run (`npx stryker run`, not incremental) at commit b0d2732 tested 9,475 mutants of 84 files in 81 minutes on an Apple M1 and scored 95.96%; `scripts/tools-doc.ts` (81.68%) was then triaged and re-run with `--mutate`, and the overall score counts that re-run (9,134 of 9,475 detected). Every file is at or above 90% except `src/dto/series.ts` (88.89%, one equivalent mutant, below).

The earlier full run (2026-12-08, 8,328 mutants, 188 minutes) scored 95.94%; the four files below 90% were then triaged and re-run with `--mutate`:

| File                       | Full run         | After triage | What was done                                                                                                                                                                                                                                            |
| -------------------------- | ---------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/transports/stdio.ts`  | 64.71%           | 100%         | The survivors exposed a defect: with only one replacement stream given, both were silently ignored. Fixed (the transport is always built and its defaults fill the missing side), with tests for each side and for a transport error without a callback. |
| `src/vrm/clock.ts`         | 78.95%           | 100%         | New tests pin the cleanup: the timer is cleared on abort, the abort listener is added with `once` and removed when the sleep ends.                                                                                                                       |
| `scripts/widget-canary.ts` | 0% (no coverage) | excluded     | A shim over the canary logic in `src/vrm/endpoints/widgets.ts` (mutated, 100% covered) that only runs against the live demo account; now out of Stryker as it is out of coverage.                                                                        |
| `src/dto/series.ts`        | 88.89%           | 88.89%       | One equivalent mutant, below.                                                                                                                                                                                                                            |

The overall score after triage is computed from the full run with the re-run files replaced: 7,985 detected (killed or timed out) of 8,305. Every file is at or above 88.89%, and every file but `series.ts` is at or above 90%.

Equivalent mutants (they cannot be killed because the program behaves the same):

- `src/dto/series.ts`, `downsample`: `items.length <= max` to `items.length < max`. When the length equals `max`, the sampling branch picks index `round(i * (max - 1) / (max - 1)) = i` for every `i`, which is the same copy the early return makes.
- `src/server.ts`, `createVrmClient` and `buildToolHost`: `deps.testOnly === undefined ? {} : { testOnly }` and the same for `now`, mutated to always spread the property. The receivers read `testOnly?.` and `now ?? Date.now`, so a property set to `undefined` behaves as a missing one.
- `src/vrm/http.ts`, `rateHeadroom`: the limiter key `"anonymous"` for a client without a token, mutated to `""`. No credential key is ever `""` or `"anonymous"` (keys are token hashes or `"demo"`), so both name the same lone, unused bucket.
- `src/vrm/http.ts`, `loginAsDemo`: `responseType: "json"` mutated to `""`, and in `authorisedRequest` `request.responseType ?? "json"` mutated to `?? ""`. `interpret` treats any type other than `"binary"` and `"text"` as JSON.
- `src/vrm/http.ts`, `authorisedRequest`: `request.body === undefined ? undefined : JSON.stringify(...)` mutated to always stringify. `JSON.stringify(undefined)` is `undefined`.
- `src/vrm/http.ts`, `forgetDemoToken`: `demo.token !== undefined &&` mutated to `true &&`. When the token is already undefined the assignment sets it to undefined again.
- `src/vrm/http.ts`, `secrets`: `this.auth.kind === "token" ? ... : []` mutated to `true ? ...`, and `demo === undefined ? secrets : [...]` mutated to always append. Both only add an `undefined` entry, and `replaceSecrets` splitting on `undefined` leaves the text as it is.
- `src/vrm/http.ts`, `vrmMessage`: the empty `catch` returning `undefined` mutated to an empty block, and `typeof body !== "object"` mutated to `false`. An empty catch leaves `body` undefined, which the next line rejects; a primitive has no own `errors`, `message` or `error` property, so nothing is collected. In `interpret`, `typeof body === "object"` before `.success === false` mutated to `true` is equivalent for the same reason.
- `src/vrm/http.ts`, `raceAbort`: `{ once: true }` mutated to `{}` or `{ once: false }`. A signal dispatches `abort` once, and the `finally` handler removes the listener anyway (a test pins that removal).
- `src/vrm/http.ts`, `interpret`: the `""` text of a successful binary response mutated to another string that does not start with `<`; the text is only used to spot an HTML page. The `retryAfter === undefined ? {} : {...}` and `vrmCode === undefined ? {} : {...}` spreads mutated to always spread: `VrmError` stores `undefined` for a missing field either way.

- `scripts/tools-doc.ts`, `toolDoc`: the `{ target: "draft-2020-12" }` argument to `jsonSchema.input` and `jsonSchema.output` mutated to `{}` or `{ target: "" }`. `portableSchema` ignores the argument and always emits draft 2020-12.
- `scripts/tools-doc.ts`, `spliceReadme`: `end < start` mutated to `end <= start`. Both markers are found by then, and two different markers cannot start at the same index.

`src/vrm/http.ts` was triaged on 2026-12-09 with `--mutate src/vrm/http.ts`: 90.53% before, 98.71% after. On a loaded machine Stryker reported seven of the equivalent mutants above as timeouts; counted as survivors the score is 97.70%.

Not killed on purpose: `src/vrm/http.ts`, `secrets`, `[]` mutated to `["Stryker was here"]` for a demo or token-less client. It only redacts that literal string from VRM bodies; a test for it would assert on the mutant's text, not on behaviour. The same holds for `scripts/tools-doc.ts`, `inputTable`, where `input.required ?? []` mutated to `["Stryker was here"]` only marks an input of that name as required.

`scripts/tools-doc.ts` was triaged on 2026-12-10 with `--mutate scripts/tools-doc.ts`: 81.68% before, 97.67% after (250 killed, 1 timeout, 6 survived, all listed above). The new tests pin the page layout, the toolset and input tables, the README blocks and a vitest config without thresholds; `spliceReadme` lost a redundant `end === -1` check that only produced equivalent mutants.

The one non-equivalent survivor in `src/server.ts` (`deps.runtime ?? createVrmRuntime()` to `&&`) is killed by a test that checks the factory uses the injected runtime. Files from 90% to 95% keep their other survivors; the HTML report (`reports/mutation/index.html`) lists them.

## MCP conformance

`npm run build && test/conformance/run.sh` runs a subset of the official suite (`@modelcontextprotocol/conformance` 0.2.0-alpha.12, the release that covers the stateless 2026-07-28 protocol) against `dist/bin.js` over HTTP, at both protocol eras:

| Era        | Scenarios                                                                                                                                                                                                                                             |
| ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2026-07-28 | server-stateless, tools-list, tools-call-error, dns-rebinding-protection, http-header-validation, resources-list, resources-read-text, resources-templates-read, sep-2164-resource-not-found, prompts-list, prompts-get-simple, prompts-get-with-args |
| 2025-11-25 | server-initialize, tools-list, tools-call-error, dns-rebinding-protection, resources-list, resources-read-text, resources-templates-read, prompts-list, prompts-get-simple, prompts-get-with-args                                                     |

Result on 2026-12-08: 73 checks pass, 14 fail as expected, 2 are skipped (no list-changed capability to test) and none fail unexpectedly. [`test/conformance/expected-failures.yml`](../test/conformance/expected-failures.yml) names each expected failure as a single check with its reason; all of them call fixture tools, prompts or resources of the reference test server (`test_error_handling`, `test://static-text` and so on) that a production server does not ship. The runner fails on a new failure and on a stale baseline entry. The suite found one real defect, fixed with a regression test: tools were advertised with `listChanged: true` although the list never changes.

## Release verification

| Check                        | How                                                                                                                                             | Result on 2026-12-08                                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Production dependency audit  | `npm audit --omit=dev`                                                                                                                          | 0 vulnerabilities                                                                                                 |
| Development dependency audit | `npm audit`                                                                                                                                     | 9 (4 low, 5 moderate), all in Stryker (`typed-rest-client`, `qs`, `minimatch`) and markdownlint (`katex`)         |
| Licence allowlist            | `npx vitest run test/licenses.test.ts`                                                                                                          | pass                                                                                                              |
| CycloneDX SBOM               | `npx @cyclonedx/cyclonedx-npm@7.0.1 --omit dev --output-format JSON --output-file sbom.cdx.json` (release workflow)                             | CycloneDX 1.7, 8 production components, validated by the tool                                                     |
| Packaged smoke               | `npm run build && node test/release/packaged-smoke.ts [--live]`                                                                                 | pass offline and live: `--version`, `tools`, `doctor --demo`, stdio `tools/list`, one call                        |
| Package contents             | `test/package-contents.test.ts`, plus `npm pack --dry-run`                                                                                      | 433 files, 478 kB packed (b0d2732); no test, fixture, spec or `.env` file                                         |
| server.json                  | `mcp-publisher validate` (v1.8.23, checksum verified; validate only), on the committed file and on the release-time file with the `.mcpb` entry | valid                                                                                                             |
| .mcpb bundle                 | `mcpb validate manifest.json`, `mcpb pack` (2.1.2) after `npm prune --omit=dev`, then `node test/release/mcpb-smoke.ts <bundle> [--live]`       | 2.8 MB, 1,320 files; starts with the manifest's own command and user_config defaults, lists tools, answers a call |
| Docker image                 | `docker build .`                                                                                                                                | not run: the Docker daemon was not running on the release machine                                                 |

The release workflow runs the SBOM, the bundle and the bundle smoke before it publishes.

## Live demo smoke

`npm run build && node test/release/live-demo-smoke.ts` calls every tool once in demo mode and probes the open API questions (grid sign, kWh flow codes) on every demo site. The dated result is in [evidence/live-demo-2026-12-08.md](evidence/live-demo-2026-12-08.md).

## Evals

[`test/evals/scenarios.json`](../test/evals/scenarios.json) holds 47 questions a VRM user asks ("Where is my boat now?", "Which of my sites have a battery under 20 % right now?"), each with the toolsets the server runs with, the tool or tools a model should call, and the concepts the tool's title or description must name. `test/evals/evals.test.ts` runs in `npm test` without a model: every expected tool must exist and be listed under the scenario's toolsets, every concept must appear in an expected tool's title or description, and every tool the server can expose must be expected by at least one scenario.

An optional live run measures what a model actually picks. It is not automated here and costs model tokens. Start the server in demo mode with the scenario's toolsets (`VRM_DEMO=1 VRM_TOOLSETS=<toolsets> node dist/bin.js`) in an MCP client, ask the question in a fresh conversation, and record the first tool the model calls. A scenario passes when that tool is in `oneOf`, or for `allOf` when the calls follow that order. Report the pass rate per toolset, with the client, model and date.

## Benchmarks

`npm run build && npm run bench` measures cold start, tool-call overhead, RSS, `tools/list` tokens and fleet engine wall time; the method and the figures are in [BENCHMARKS.md](BENCHMARKS.md).

## In CI

- Tests and coverage on Node 22 and 24.
- Packaged smoke test on Ubuntu, macOS and Windows: `npm pack`, install the tarball into an empty directory, start `vrm-mcp` over stdio and list tools, then `test/release/packaged-smoke.ts`.
- MCP conformance subset (`test/conformance/run.sh`).
- Inspector `--strict` on a Node version inside the Inspector's engines range.
- Scheduled live smoke against the demo account plus a check that the pinned VRM OpenAPI files have not changed (`spec/`). Non-blocking; opens an issue on drift.
- Freshness checks for generated docs: [TOOLS.md](TOOLS.md), the README tool table, [CONFIGURATION.md](CONFIGURATION.md) and [API-COVERAGE.md](API-COVERAGE.md) must match what the scripts generate (`npm run docs:generate`).
