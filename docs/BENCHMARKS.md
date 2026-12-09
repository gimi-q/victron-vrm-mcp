# Benchmarks

Unofficial project, not affiliated with or endorsed by Victron Energy.

Reproduce with `npm run build && npm run bench` ([test/bench/benchmarks.bench.ts](../test/bench/benchmarks.bench.ts)); the report is written to `reports/bench/benchmarks.md`. Nothing reaches the network: the stdio child gets a dummy token and is only asked for `tools/list`, and every tool call goes to the in-process fake VRM.

What is measured:

- Cold start: spawn `node dist/bin.js`, connect an MCP client over stdio, first `tools/list` answered. One warm-up run, then 15.
- RSS of that child process after its first `tools/list` (`ps -o rss`).
- Tool-call overhead: `vrm_get_user_me` through a real client with the cache off, so every call runs the whole path (MCP, input and output validation, rate limiter, HTTP core, DTO, sanitizer) against a fake VRM that answers at once. The fake's own time is measured separately and subtracted. 100 warm-up calls, then 1,000.
- `tools/list` size per toolset in tokens, estimated as characters / 4 (the same estimate as `test/token-budget.test.ts`).
- Fleet engine wall time on mock fleets of 1,000 and 5,000 sites, every page of a resumed run included. The clock is the test clock, so rate-limit waits take no real time: the figure is the engine's own cost. Against the real VRM the per-site passes are bound by the rate limit (a burst of 200, then about 3 requests per second), not by this cost.

These figures come from a shared development machine that was running other work (load average about 20 on 8 cores), so treat the latencies as upper bounds.

## Machine

- Darwin 23.0.0, Apple M1, 8 logical cores, 16 GiB RAM
- Node v24.13.0
- Load average at start (1, 5, 15 min): 18.5, 20.7, 23.8
- Date: 2026-12-08

## Cold start and memory (stdio, `node dist/bin.js`)

| Toolsets                   | Tools | Runs | p50    | p95    | RSS after first tools/list (median) |
| -------------------------- | ----- | ---- | ------ | ------ | ----------------------------------- |
| default (core, composites) | 10    | 15   | 214 ms | 330 ms | 92.2 MiB                            |
| all                        | 34    | 15   | 187 ms | 223 ms | 94.3 MiB                            |

## Tool-call overhead (vrm_get_user_me, cache off, fake VRM)

Fake VRM's own time per request (p50): 0.01 ms. Figures below are per call, minus that.

| Transport                                               | Calls | p50     | p95     | p99     |
| ------------------------------------------------------- | ----- | ------- | ------- | ------- |
| stdio (in-memory pipe)                                  | 1000  | 0.13 ms | 0.35 ms | 0.95 ms |
| HTTP, stateless (handler.fetch, one server per request) | 1000  | 2.98 ms | 6.76 ms | 8.44 ms |

## tools/list size (tokens, estimated as characters / 4)

Figures at b0d2732. The current ones are in [`test/__toolsnaps__/_token-budget.json`](../test/__toolsnaps__/_token-budget.json), which `test/token-budget.test.ts` checks on every run; it wins if this table drifts.

| Toolset        | Tools | Tokens |
| -------------- | ----- | ------ |
| default        | 10    | 4043   |
| core           | 7     | 2777   |
| composites     | 3     | 1267   |
| stats          | 2     | 1601   |
| alarms         | 2     | 1218   |
| diagnostics    | 3     | 1698   |
| dess           | 4     | 2653   |
| reports        | 3     | 2718   |
| fleet          | 2     | 1299   |
| widgets        | 1     | 1243   |
| location       | 2     | 1085   |
| admin-readonly | 5     | 2418   |
| all            | 34    | 19972  |

## Fleet engine (manual clock: rate-limit waits cost no real time)

| Run                                     | Sites | Calls (pages) | VRM requests | Wall time |
| --------------------------------------- | ----- | ------------- | ------------ | --------- |
| alarm summary (bulk list only)          | 1000  | 1             | 2            | 43 ms     |
| alarm summary with per-site alarm log   | 1000  | 1             | 102          | 60 ms     |
| SoC overview, bulk search (admin token) | 1000  | 1             | 4            | 45 ms     |
| SoC overview, per-site stats (no admin) | 1000  | 1             | 1003         | 107 ms    |
| alarm summary (bulk list only)          | 5000  | 1             | 2            | 17 ms     |
| alarm summary with per-site alarm log   | 5000  | 1             | 502          | 142 ms    |
| SoC overview, bulk search (admin token) | 5000  | 1             | 8            | 90 ms     |
| SoC overview, per-site stats (no admin) | 5000  | 6             | 5018         | 406 ms    |
