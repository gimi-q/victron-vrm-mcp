/**
 * Widget canary. The VRM widget endpoints are maintained but no longer in the public OpenAPI spec,
 * so Victron can retire one without notice. This script calls every allowlisted widget on the
 * public demo installation (demo mode: the server logs in as the demo user itself; no token is
 * needed or printed) and reports which ones are gone (HTTP 404) or changed shape.
 *
 * Usage (a scheduled CI job runs exactly this):
 *   npm run build && node scripts/widget-canary.ts
 *
 * Exit code 0: every widget answered. 1: a widget is gone or changed shape; update WIDGETS in
 * src/vrm/routes.ts and test/fixtures/widgets/verification.json. 2: inconclusive (VRM unreachable
 * or rate limited); retry later.
 *
 * The logic lives in src/vrm/endpoints/widgets.ts (runWidgetCanary, canaryExitCode), where it is
 * unit- and mutation-tested against the fake VRM. This file only wires it to the network, so it
 * runs the built code in dist/ and type-checks against src/.
 */
import type * as Http from "../src/vrm/http.js";
import type * as Widgets from "../src/vrm/endpoints/widgets.js";

const dist = (path: string): string => new URL(`../dist/${path}`, import.meta.url).href;
const { VrmHttp } = (await import(dist("vrm/http.js"))) as typeof Http;
const { canaryExitCode, DEMO_CANARY_PROBES, DEMO_CANARY_SITE, runWidgetCanary, WIDGETS_VERIFIED_AT } = (await import(
  dist("vrm/endpoints/widgets.js")
)) as typeof Widgets;

const vrm = new VrmHttp({ auth: { kind: "demo" }, timeoutMs: 30_000, cache: false });
const report = await runWidgetCanary(vrm, DEMO_CANARY_SITE, DEMO_CANARY_PROBES);
const summary = { checkedAt: new Date().toISOString(), listVerifiedAt: WIDGETS_VERIFIED_AT, ...report };
process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
process.exitCode = canaryExitCode(report.verdict);
