# ADR-012: Opt-in write tier with human approval

- Status: Accepted, 2026-12-10
- Revises: [ADR-004](ADR-004-read-only.md) (read-only becomes the default, not the only mode)

## Context

ADR-004 shipped v1.0 read-only because a model can be steered by prompt injection in the data it reads (site names, notes, alarm names), and a VRM access token has no scopes: it can do everything its user can. Users asked to change a few things from their assistant as well: clear an alarm, adjust an alarm rule, tag a site, switch Dynamic ESS off. The risk does not go away; the decision is how to let a person allow specific changes without letting the model approve its own actions.

The MCP 2026-07-28 revision gathers user input in a tool call through `input_required` results (multi-round-trip requests): the server returns an embedded `elicitation/create` form, the client asks the human and calls the tool again with the answer. On 2025-era connections the server sends `elicitation/create` while the call is open. In both, the question is shown and answered by the client application, outside the model's turn. `@modelcontextprotocol/server` 2.4.0 implements both; we checked its types and ran both eras against our transports (`test/write-dual-era.test.ts`).

## Decision

**Off by default, invisible unless enabled.** The write tools are in an opt-in `write` toolset. They are listed only when both `VRM_WRITE=1` and `VRM_WRITE_SITES` (an explicit list of site ids, no wildcard) are set. `VRM_WRITE_SITES` must be a subset of `VRM_ALLOWED_SITES` when that is set. Startup is refused for `VRM_WRITE` without sites, with `VRM_DEMO`, with `MCP_HTTP_CREDENTIAL_MODE=per-request`, or together with an explicit `VRM_READ_ONLY=true`. With the tier off, read-only mode is exactly the v1.0 fail-closed selection.

**One gate, structurally.** Write routes live in the route allowlist with `write: true`. `VrmHttp.request()`, the only call a tool handler can reach through its `VrmClient`, refuses them. They are sent only by `VrmHttp.executeWrite()`, which is not part of `VrmClient`; the gate (`src/write/gate.ts`) is its only caller and reads it from the tool deps, which handlers never receive. A write tool definition can read state and describe a change as data; it cannot send anything. Tests pin all three locks (`src/vrm/http.test.ts`, `test/invariants.test.ts`, `test/write-gate-source.test.ts`).

**Every write goes through the same steps:**

1. Input is validated (zod, strict) and the site must be in `VRM_WRITE_SITES`.
2. The current state is read from VRM, bypassing the cache and never sharing a request already in flight.
3. The server writes a plain-language summary, "before -> after" per field, from validated values and sanitised VRM names. Nothing the model wrote as free text is in it. High-risk tools (Dynamic ESS) start with a warning and list the effects on battery and grid behaviour.
4. A human approves it: an elicitation form with that summary and one "Apply this change" tick, unticked by default. Only an accepted form with the tick set approves; decline, cancel, an unticked or malformed answer, or no answer before the timeout (5 minutes) writes nothing and says so.
5. The write is sent once. It is never retried, also not on 429 or 5xx, and it counts against `VRM_WRITE_MAX_PER_HOUR` (default 20, per process). A cancel by the caller is honoured only until the request is handed to fetch: while it waits for a rate-limit slot (at most one `VRM_TIMEOUT_MS` in total) a cancel sends nothing and is audited as `cancelled`; once sent, it runs to VRM's answer or the request timeout, so it is never cut off half-sent; any failure after sending, an interruption included, is reported as "may or may not have been applied" with the read tool to check, and audited with an error code.
6. Cached reads of that site are dropped, and a read that was in flight across the write is neither cached nor joined by reads that start after it, so later reads cannot serve the state from before it. The state is read back and compared with the plan. A mismatch or failed read-back is reported as unverified; VRM offers no read for some values (the favourite mark), which is reported as not verifiable.
7. One audit line goes to stderr (JSON, at `warn`) and, with `VRM_AUDIT_LOG`, to a file (owner-only, no symlinks, kept open): tool, site, outcome, approval mode, the changed fields with their values, verification, error code. Never a token.

Every value that will be written is shown in full, never cut, and nothing is sent that the summary does not show: a field every request must carry (an alarm rule's enabled flag and delay) that VRM did not return and the caller did not give is refused, never filled with a default, and an alarm rule's enum values that are not being changed are sent back exactly as VRM returned them (non-integer values are refused); only labels VRM supplies (site, alarm and device names, attribute units) are quoted and capped, so they cannot add lines to the summary. A value that sanitising would change (invisible, control or reordering characters) is refused before anyone is asked, so the human always approves exactly the text VRM receives.

**Re-planning after the answer (2025-era).** A legacy answer arrives in the same call, possibly minutes after the question. Before writing, the gate reads the state again and plans the change once more; if the request or summary differs from what the human approved, or the fresh read fails, it refuses, audits the refusal and writes nothing. (2026-07-28 answers are always re-planned and checked against the signed digest, see below.)

`dry_run: true` stops after step 3. A change that VRM already has stops there too, without asking.

**Binding the answer to the change (2026-07-28).** The answer comes back in a new request from the client. The server's `requestState` is HMAC-signed with a per-process key and names the tool, a digest of the arguments and a digest of the planned request and summary; it expires with the approval timeout and its nonce works once. If the state no longer matches (VRM changed in between), the human is asked again with the fresh summary and a note that it changed.

**Clients that cannot ask.** A client without form elicitation gets an `approval_required` error that says what to do, and nothing is written. Only an operator who sets `VRM_WRITE_APPROVAL=host` makes the server rely on the host's own tool-call prompt instead; the tools carry `readOnlyHint: false` and, where state is replaced or removed, `destructiveHint: true`, so hosts that prompt on those hints do. This is weaker (a host may auto-approve) and logs a warning at startup.

**Transports.** stdio supports both eras. The stateless HTTP transport supports approval for 2026-07-28 clients (the round trip needs no server-to-client channel); 2025-era clients over HTTP have none and are refused. The hosted Cloudflare Worker refuses to start with `VRM_WRITE` or `VRM_WRITE_SITES` set: it stays read-only.

**Scope.** Clear an active alarm; create, update or delete an alarm rule; add or remove a user tag; set the favourite mark; reset the solar or consumption forecast; update a site's name, notes, no-data alarm delay and realtime updates; update an existing Dynamic ESS configuration (on/off, grid charge/discharge restriction, selling to the grid, power limits, battery capacity and cycle cost). Out of scope, not added: users, invites, sharing, unlinking, site transfer, user rights, groups, access tokens, avatars, custom widgets, adding sites, and the settings that grant control or access (`inverterChargerControl`, `restrictNodeRed`), the phone number, the geofence and alarm monitoring levels. Readings of the spec where it is ambiguous are listed in [KNOWN-LIMITATIONS.md](../KNOWN-LIMITATIONS.md).

## Threat analysis

| Threat                                                      | Control                                                                                                                                              |
| ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| Injected text steers the model into a write                 | The human sees the server's summary of the exact change and must tick to approve; the model cannot answer the form.                                  |
| The model words the approval request to mislead             | The summary is built by the server from validated values; tool arguments that are text (tags, names, notes) must be clean text and are shown quoted. |
| A recorded approval is replayed, or used for another change | HMAC-signed state bound to tool, arguments and plan; expires; single-use nonce.                                                                      |
| A write reaches a site the operator did not choose          | `VRM_WRITE_SITES` checked by the gate and again by `executeWrite`; `VRM_ALLOWED_SITES` and the body site policy still apply.                         |
| A write is repeated by a retry                              | Writes never retry, follow no redirect and are not shared; 429/5xx/timeouts are reported as "may or may not have been applied".                      |
| A loop of approved writes                                   | `VRM_WRITE_MAX_PER_HOUR`; every approval is a separate human action.                                                                                 |
| A handler reaches a write route directly                    | `request()` refuses write routes; the writer is not in the handler context; source invariant test.                                                   |
| Nobody can tell later what was changed                      | Audit line per decision, on stderr and optionally a file; result carries before, after and verified.                                                 |
| Location revealed through an alarm rule on a GPS attribute  | Writes on such rules need `VRM_LOCATION_PRECISION=exact`, as reading them does (ADR-005).                                                            |

Residual risks: the human may approve without reading; a compromised client can answer the form itself (it holds the connection to the server anyway); with `VRM_WRITE_APPROVAL=host` the protection is only as good as the host's prompt; the hourly cap and nonce store are per process, as in [KNOWN-LIMITATIONS.md](../KNOWN-LIMITATIONS.md).

## Why elicitation

Annotations alone (`destructiveHint`) are advice to the host, and some hosts auto-approve tool calls. A confirmation argument (`confirm: true`) is filled in by the model, which is the party we do not trust. Elicitation is answered by the client application, so the approval is a human action that the model can request but cannot perform, and the server controls what the human is shown.

## Consequences

- Read-only stays the default and is unchanged; the `write` toolset costs nothing until enabled, and has its own token budget (`test/token-budget.test.ts`).
- The write tools' contract is pinned by toolsnaps like every other tool; adding a write tool needs a WriteToolDef, a route marked `write: true`, tests through the gate, and a row in the scope above.
- Users of clients without elicitation must change settings in the VRM portal, or the operator accepts the weaker host approval.
