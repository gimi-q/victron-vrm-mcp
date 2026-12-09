/**
 * One successful call per registered tool, for matrices that must exercise every tool (the
 * dual-era matrix). Every VRM route the tools use is scripted from a fixture with provenance
 * (test/fixtures), so the bodies are real demo-account captures or official spec examples, not
 * invented shapes. Arguments are the tool's minimal valid arguments (minimal-args.ts) plus the
 * entries in ARGS where a fixture was captured for specific arguments.
 *
 * A new tool needs a route here (unscripted routes answer 404) and, if its minimal arguments do
 * not fit its fixture, an ARGS entry; test/dual-era.test.ts fails until it has both.
 */
import { loadFixture } from "../support/fixtures.js";
import { SITE_ID, minimalArgs } from "./minimal-args.js";
import type { FakeVrm } from "../support/fake-vrm.js";
import type { Tool } from "@modelcontextprotocol/client";

const body = (domain: string, name: string): unknown => loadFixture(domain, name).body;
const site = (leaf: string) => `/installations/${SITE_ID}/${leaf}`;

/** Arguments that match the fixture each tool's routes are scripted with. */
const ARGS: Readonly<Record<string, Readonly<Record<string, unknown>>>> = {
  vrm_get_stats: { type: "live_feed", interval: "hours" },
  vrm_get_overall_stats: { type: "kwh" },
  vrm_get_widget: {
    widget: "Graph",
    attributeCodes: ["V", "SOC"],
    instance: 288,
    start: 1_796_661_082,
    end: 1_796_661_682
  },
  vrm_get_firmwares: { feedChannel: "release", victronConnectVersion: "6.10" },
  vrm_download_report: { type: "kwh", format: "csv", preset: "last7d" },
  vrm_get_production_report: { preset: "last7d" },
  vrm_get_alarms_report: { preset: "last7d" },
  vrm_get_reset_forecasts: { resetType: "solar" },
  vrm_search_user_installations: { query: "yacht" },
  vrm_search_installations_by_attribute: { query: "x" }
};

export function happyArgs(tool: Tool): Record<string, unknown> {
  return { ...minimalArgs(tool), ...ARGS[tool.name] };
}

/** Scripts every route any tool calls with a fixture. */
export function scriptAllRoutes(fake: FakeVrm): FakeVrm {
  const csv = loadFixture("reports", "download-kwh-csv").body as string;
  return fake
    .on("GET", "/users/me", { json: body("users", "me") })
    .on("GET", "/users/22/installations", { json: body("location", "installation-extended") })
    .on("GET", "/users/22/search", { json: body("users", "search") })
    .on("POST", "/users/22/get-site-id", { json: body("users", "get-site-id") })
    .on("GET", "/users/22/invites", { json: body("fleet", "invites") })
    .on("GET", "/users/22/groups-overview", { json: body("fleet", "groups-overview") })
    .on("GET", "/users/22/accesstokens", { json: body("fleet", "access-tokens") })
    .on("GET", "/installation-data-attributes", { json: body("fleet", "installation-data-attributes") })
    .on("GET", "/data-attributes", { json: body("diagnostics", "data-attributes") })
    .on("GET", "/firmwares", { json: body("diagnostics", "firmwares") })
    .on("GET", site("users"), { json: body("fleet", "installation-users") })
    .on("GET", site("system-overview"), { json: body("installations", "system-overview") })
    .on("GET", site("tags"), { json: body("installations", "tags") })
    .on("GET", site("stats"), { json: body("stats", "live-feed-hours") })
    .on("GET", site("overallstats"), { json: body("stats", "overall-kwh") })
    .on("GET", site("alarm-log"), { json: body("alarms", "alarm-log") })
    .on("GET", site("alarms"), { json: body("alarms", "rules") })
    .on("GET", site("diagnostics"), { json: body("diagnostics", "diagnostics") })
    .on("GET", site("dynamic-ess"), { json: body("dess", "dynamic-ess") })
    .on("GET", site("dynamic-ess-settings"), { json: body("dess", "settings") })
    .on("GET", site("vehicle-dess-settings"), { json: body("dess", "vehicle") })
    .on("GET", site("reset-forecasts"), { json: body("dess", "reset-forecasts") })
    .on("GET", site("widgets/Graph"), { json: body("widgets", "graph-voltage-soc") })
    .on("GET", site("gps-download"), {
      body: body("location", "gps-empty") as string,
      headers: { "content-type": "application/vnd.google-earth.kml+xml" }
    })
    .onReports("GET", "/download", { body: csv, headers: { "content-type": "text/csv" } })
    .onReports("POST", "/production-report", { json: body("reports", "production-report") })
    .onReports("POST", "/alarms-report", { json: body("reports", "alarms-report-empty") });
}
