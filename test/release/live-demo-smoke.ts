/**
 * Live smoke of every tool against the public VRM demo account, through the server's own demo
 * mode (VRM_DEMO=1). Read-only: the server exposes no write tool, and the only POSTs it can send
 * are the read-safe ones declared in src/vrm/routes.ts.
 *
 *   npm run build && node test/release/live-demo-smoke.ts > summary.md
 *
 * Calls each tool once with the realistic arguments in LIVE (a listed tool without an entry is
 * called with no arguments and shows up as an input error), sequentially (the server's own limiter paces the
 * requests), then probes the open API-semantics questions (grid sign, kWh flow codes) on every
 * demo site. Prints a markdown summary: per tool the outcome, the error code if any, the size of
 * structuredContent and the latency. It prints no names, coordinates, e-mails or tokens: only
 * tool names, site ids of the public demo account, numbers and VRM attribute codes.
 */
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { structuredOf } from "../support/tool-error.js";

const ROOT = join(import.meta.dirname, "..", "..");
const NOW_S = Math.floor(Date.now() / 1000);
/** Demo sites: 151734 a yacht with GPS, 219742 an ESS system, 374891 a site with EV chargers. */
const YACHT = 151_734;
const ESS = 219_742;
const EVS = 374_891;
const DEMO_USER = 22;

type Args = Record<string, unknown>;
interface Structured {
  data?: Record<string, unknown>;
  meta?: { demo?: boolean };
  error?: { code?: string; message?: string };
}

const client = new Client({ name: "live-demo-smoke", version: "0.0.0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [join(ROOT, "dist", "bin.js")],
    env: {
      PATH: process.env.PATH ?? "",
      VRM_DEMO: "1",
      VRM_TOOLSETS: "all,widgets,location,admin-readonly",
      LOG_LEVEL: "warn"
    },
    stderr: "ignore"
  })
);

async function call(
  name: string,
  args: Args
): Promise<{ structured: Structured; isError: boolean; bytes: number; ms: number }> {
  const started = performance.now();
  const result = await client.callTool({ name, arguments: args });
  const ms = Math.round(performance.now() - started);
  const structured = (structuredOf(result) ?? {}) as Structured;
  return { structured, isError: result.isError === true, bytes: JSON.stringify(structured).length, ms };
}

/** Values found while running, for tools whose arguments come from another tool's answer. */
const found: { portalId?: string | undefined; idVehicle?: string | undefined } = {};

const LIVE: Record<string, () => Args> = {
  vrm_capabilities: () => ({ maxSites: 10 }),
  vrm_list_installations: () => ({}),
  vrm_search_user_installations: () => ({ query: "Yacht" }),
  vrm_find_site_id: () => ({ identifier: found.portalId ?? "000000000000" }),
  vrm_get_installation_tags: () => ({ idSite: YACHT }),
  vrm_get_system_overview: () => ({ idSite: ESS }),
  vrm_get_live_status: () => ({ idSite: ESS }),
  vrm_get_energy_summary: () => ({ idSite: ESS, preset: "yesterday" }),
  vrm_site_health_check: () => ({ idSite: YACHT }),
  vrm_get_stats: () => ({ idSite: ESS, preset: "today" }),
  vrm_get_overall_stats: () => ({ idSite: ESS }),
  vrm_get_alarm_log: () => ({ idSite: YACHT, count: 50 }),
  vrm_get_alarm_rules: () => ({ idSite: YACHT }),
  vrm_get_diagnostics: () => ({ idSite: ESS, count: 100 }),
  vrm_get_data_attributes: () => ({ search: "bs", limit: 5 }),
  vrm_get_firmwares: () => ({ feedChannel: "release", victronConnectVersion: "6.10", limit: 5 }),
  vrm_get_dynamic_ess: () => ({ idSite: EVS }),
  vrm_get_dynamic_ess_settings: () => ({ idSite: ESS }),
  vrm_get_vehicle_dess_settings: () => ({ idSite: EVS, idVehicle: found.idVehicle ?? "1" }),
  vrm_get_reset_forecasts: () => ({ idSite: ESS, resetType: "solar" }),
  vrm_download_report: () => ({ idSite: ESS, preset: "yesterday", detail: "summary" }),
  vrm_get_production_report: () => ({ siteIds: [ESS], preset: "last7d" }),
  vrm_get_alarms_report: () => ({ siteIds: [YACHT], preset: "last7d" }),
  vrm_fleet_alarm_summary: () => ({}),
  vrm_fleet_soc_overview: () => ({ maxSeconds: 30 }),
  vrm_get_widget: () => ({ idSite: ESS, widget: "BatterySummary" }),
  vrm_get_site_location: () => ({ idUser: DEMO_USER, idSite: YACHT }),
  vrm_get_gps_track: () => ({ idSite: YACHT, start: NOW_S - 7 * 86_400, end: NOW_S, maxPoints: 50 }),
  vrm_list_installation_users: () => ({ idSite: YACHT }),
  vrm_list_access_tokens: () => ({}),
  vrm_list_groups: () => ({}),
  vrm_list_user_invites: () => ({}),
  vrm_search_installations_by_attribute: () => ({ query: "bs>=0", count: 5 }),
  vrm_get_user_me: () => ({})
};

const { tools } = await client.listTools();
const order = [...Object.keys(LIVE), ...tools.map((tool) => tool.name)].filter(
  (name, index, all) => all.indexOf(name) === index && tools.some((tool) => tool.name === name)
);
const rows: string[] = [];
let passed = 0;
for (const name of order) {
  const args = LIVE[name]?.() ?? {};
  const { structured, isError, bytes, ms } = await call(name, args);
  const text = JSON.stringify(structured);
  if (name === "vrm_list_installations") found.portalId = /"(?:identifier|portalId)":"([0-9a-f]{12})"/.exec(text)?.[1];
  if (name === "vrm_get_dynamic_ess") found.idVehicle = /"idVehicle":"?(\w+)/.exec(text)?.[1];
  const outcome = isError
    ? `error (${structured.error?.code ?? "input validation"})`
    : structured.meta?.demo === true
      ? "ok"
      : "ok, meta.demo missing";
  if (!isError && structured.meta?.demo === true) passed += 1;
  rows.push(`| \`${name}\` | ${outcome} | ${bytes} | ${ms} |`);
}

// Open API-semantics questions: grid sign and kWh flow codes, on every demo site.
const sites = (await call("vrm_list_installations", {})).structured.data?.installations as
  { idSite: number }[] | undefined;
const probes: string[] = [];
for (const { idSite } of sites ?? []) {
  const live = await call("vrm_get_live_status", { idSite });
  const readings = (live.structured.data?.readings ?? []) as { name: string; value: number | null; stale: boolean }[];
  const value = (reading: string) => {
    const found = readings.find((entry) => entry.name === reading);
    return found?.value === null || found === undefined
      ? "n/a"
      : `${Math.round(found.value)}${found.stale ? " (stale)" : ""}`;
  };
  const energy = await call("vrm_get_energy_summary", { idSite, preset: "last30d" });
  const flows = ((energy.structured.data?.flows ?? []) as { code: string; kWh: number }[])
    .filter((flow) => flow.kWh !== 0)
    .map((flow) => `${flow.code} ${flow.kWh.toFixed(1)}`)
    .join(", ");
  const totals = ((energy.structured.data?.totals ?? []) as { name: string; kWh: number }[])
    .map((total) => `${total.name} ${total.kWh.toFixed(1)}`)
    .join(", ");
  probes.push(
    `| ${idSite} | ${value("pv")} | ${value("load")} | ${value("grid")} | ${value("battery")} | ${value("soc")} | ${flows || "none"} | ${totals || (energy.isError ? `error (${energy.structured.error?.code ?? "?"})` : "none")} |`
  );
}
await client.close();

console.log(
  [
    `# Live demo smoke, ${new Date().toISOString().slice(0, 10)}`,
    "",
    `Server: \`node dist/bin.js\` in demo mode (VRM_DEMO=1), every toolset enabled. ${passed} of ${order.length} tools returned data with meta.demo true.`,
    "",
    "| Tool | Outcome | structuredContent bytes | Latency ms |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
    "## Grid sign and kWh flow codes per demo site",
    "",
    "Live values in W (SoC in %), last 30 days in kWh. Flow codes with a zero total are left out.",
    "",
    "| idSite | PV | Load | Grid | Battery | SoC | Flow codes (kWh) | Totals (kWh) |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...probes,
    ""
  ].join("\n")
);
