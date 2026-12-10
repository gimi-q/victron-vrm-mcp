/**
 * The path allowlist. Every request the core makes is one of these routes; anything else is
 * impossible to express. Path parameters are validated by kind and percent-encoded, so a value
 * such as idSite "1/../../x" can never change the path.
 *
 * The table holds exactly the routes some tool or the CLI calls (test/routes-used.test.ts fails
 * on an unused one): an unused entry is reachable surface with no test behind it. Read routes are
 * GETs plus the documented read-only POST lookups and report generators. Write routes (`write:
 * true`, ids starting "write.") change state; VrmHttp.request() refuses them and only the write
 * gate (src/write/gate.ts) sends them, after human approval (ADR-012). docs/API-COVERAGE.md lists
 * the operations left out and why.
 *
 * Runtime-agnostic: no Node imports.
 */
import { VrmError } from "./errors.js";

export type Host = "api" | "reports";
export type Method = "GET" | "POST" | "PUT" | "DELETE";

export interface RouteDef {
  readonly host: Host;
  readonly method: Method;
  /** Path template relative to the host base, with {placeholders}. */
  readonly path: string;
  /** Default cache TTL for successful GETs, ms. 0 disables caching for the route. */
  readonly ttlMs: number;
  /** Internal routes (demo login) cannot be called through the public client API. */
  readonly internal?: boolean;
  /** State-changing routes: refused by request(); only the write gate's executor sends them (ADR-012). */
  readonly write?: boolean;
  /** Every place this route may carry a site id, and its VRM_ALLOWED_SITES policy. See sites.ts. */
  readonly sites: SitePolicy;
}

/**
 * Where a route carries site ids and how VRM_ALLOWED_SITES applies to it.
 * - query / body: the only query keys and body fields (any depth) allowed to hold a site id.
 *   Any other site-like key is rejected, allowlist or not (fail closed).
 * - results: what happens to a multi-site response when VRM_ALLOWED_SITES is set:
 *   "none" (the route returns data for a single site, or none),
 *   "filter" (the arrays at `records` hold one site per element; elements whose site id is not
 *   allowed, or is missing or unparseable, are removed; a generic deep scan runs after that as a
 *   second line of defence),
 *   "deny" (the route cannot be bounded to the allowlist, or its response shape is not yet
 *   captured, so it is refused).
 */
export interface SitePolicy {
  readonly query: readonly string[];
  readonly body: readonly string[];
  readonly results: "none" | "filter" | "deny";
  /** Dot paths of the arrays of per-site records; required for "filter". */
  readonly records?: readonly string[];
}

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** Live-verified widget names (Graph plus the 22 state/summary/diagnostic widgets). */
export const WIDGETS = [
  "Graph",
  "VeBusState",
  "InverterChargerState",
  "ChargerRelayState",
  "SolarChargerRelayState",
  "GatewayRelayState",
  "GatewayRelayTwoState",
  "Status",
  "VeBusWarningsAndAlarms",
  "InverterChargerWarningsAndAlarms",
  "BatterySummary",
  "SolarChargerSummary",
  "EvChargerSummary",
  "GlobalLinkSummary",
  "MotorSummary",
  "PVInverterStatus",
  "TankSummary",
  "TempSummaryAndGraph",
  "DCMeter",
  "BMSDiagnostics",
  "LithiumBMS",
  "HistoricData",
  "IOExtenderInOut"
] as const;

const NO_SITES: SitePolicy = { query: [], body: [], results: "none" };
/** Multi-site routes whose response shape is not captured yet: refused under an allowlist. */
const UNBOUNDED: SitePolicy = { query: [], body: [], results: "deny" };

const api = (path: string, ttlMs: number, extra: Partial<RouteDef> = {}): RouteDef => ({
  host: "api",
  method: "GET",
  path,
  ttlMs,
  sites: NO_SITES,
  ...extra
});
/** A state-changing route on one site: never cached, the site only in the path. */
const write = (method: Exclude<Method, "GET">, path: string): RouteDef => ({
  host: "api",
  method,
  path,
  ttlMs: 0,
  write: true,
  sites: NO_SITES
});
const reports = (path: string, method: Method, ttlMs: number, sites: SitePolicy = NO_SITES): RouteDef => ({
  host: "reports",
  method,
  path,
  ttlMs,
  sites
});

export const ROUTES = {
  "auth.loginAsDemo": api("/auth/loginAsDemo", 0, { internal: true }),

  "users.me": api("/users/me", 5 * MINUTE),
  "users.installations": api("/users/{idUser}/installations", 2 * MINUTE, {
    sites: { query: ["idSite"], body: [], results: "filter", records: ["records"] }
  }),
  "users.accessTokens": api("/users/{idUser}/accesstokens", MINUTE),
  // Live shape: { results: [{ site_id, site_name, ... }] } (evidence/probes/search.json).
  "users.search": api("/users/{idUser}/search", MINUTE, {
    sites: { query: [], body: [], results: "filter", records: ["results"] }
  }),
  // Kept "deny" after capture (B1-A, 2026-12-07): the live body also has transfersIncoming and
  // transferOutcomes, which the spec does not describe and the demo returns empty, so a filter on
  // them cannot be proven; site-group and team invites carry no site id at all.
  "users.invites": api("/users/{idUser}/invites", MINUTE, { sites: UNBOUNDED }),
  // Kept "deny" (B1-A): each team or installation group aggregates many sites. Filtering siteIds
  // would still expose the names and member/site counts of groups outside the allowlist.
  "users.groupsOverview": api("/users/{idUser}/groups-overview", 2 * MINUTE, { sites: UNBOUNDED }),
  // Resolves a portal identifier to an idSite; the answer cannot be checked before the call, so
  // it is refused when VRM_ALLOWED_SITES is set.
  "users.getSiteId": api("/users/{idUser}/get-site-id", 0, {
    method: "POST",
    sites: { query: [], body: ["installation_identifier"], results: "deny" }
  }),

  "installations.alarms": api("/installations/{idSite}/alarms", MINUTE),
  "installations.alarmLog": api("/installations/{idSite}/alarm-log", 30 * SECOND),
  "installations.systemOverview": api("/installations/{idSite}/system-overview", 30 * SECOND),
  "installations.diagnostics": api("/installations/{idSite}/diagnostics", 30 * SECOND),
  "installations.dynamicEss": api("/installations/{idSite}/dynamic-ess", MINUTE),
  "installations.dynamicEssSettings": api("/installations/{idSite}/dynamic-ess-settings", MINUTE),
  "installations.vehicleDessSettings": api("/installations/{idSite}/vehicle-dess-settings", MINUTE),
  "installations.gpsDownload": api("/installations/{idSite}/gps-download", MINUTE),
  "installations.tags": api("/installations/{idSite}/tags", 5 * MINUTE),
  "installations.stats": api("/installations/{idSite}/stats", MINUTE),
  "installations.overallStats": api("/installations/{idSite}/overallstats", MINUTE),
  "installations.users": api("/installations/{idSite}/users", 2 * MINUTE),
  "installations.resetForecasts": api("/installations/{idSite}/reset-forecasts", MINUTE),
  "installations.widget": api("/installations/{idSite}/widgets/{widget}", 30 * SECOND),

  // Spec shape (2026-12-07; the demo gets 403): { records: [{ idSite, description, value_<code> }],
  // attributes, num_records }. One site per record, so it is filtered to the allowlist. The filter
  // does not touch num_records, so the endpoint schema never reads it (no unfiltered count leaks);
  // attributes is per-code metadata, not per-site data.
  "installationDataAttributes.search": api("/installation-data-attributes", MINUTE, {
    sites: { query: [], body: [], results: "filter", records: ["records"] }
  }),
  "dataAttributes.list": api("/data-attributes", 30 * MINUTE),
  "firmwares.list": api("/firmwares", 30 * MINUTE),

  "reports.download": reports("/download", "GET", 0, { query: ["idSite"], body: [], results: "none" }),
  // Without siteIds these reports cover every site of the user, so under VRM_ALLOWED_SITES the
  // rows in `data` are filtered by their site id as well (live shape: { status, data: [{ siteId }] }).
  "reports.productionReport": reports("/production-report", "POST", 0, {
    query: [],
    body: ["idSite", "siteIds"],
    results: "filter",
    records: ["data"]
  }),
  "reports.alarmsReport": reports("/alarms-report", "POST", 0, {
    query: [],
    body: ["idSite", "siteIds"],
    results: "filter",
    records: ["data"]
  }),

  "write.clearAlarm": write("POST", "/installations/{idSite}/clear-alarm"),
  "write.alarmRuleAdd": write("POST", "/installations/{idSite}/alarms"),
  "write.alarmRuleEdit": write("PUT", "/installations/{idSite}/alarms"),
  "write.alarmRuleDelete": write("DELETE", "/installations/{idSite}/alarms"),
  "write.tagAdd": write("PUT", "/installations/{idSite}/tags"),
  "write.tagRemove": write("DELETE", "/installations/{idSite}/tags"),
  "write.favorite": write("POST", "/installations/{idSite}/favorite"),
  "write.resetForecasts": write("POST", "/installations/{idSite}/reset-forecasts"),
  "write.settings": write("POST", "/installations/{idSite}/settings"),
  "write.dessSettings": write("POST", "/installations/{idSite}/dynamic-ess-settings")
} as const satisfies Readonly<Record<string, RouteDef>>;

export type RouteId = keyof typeof ROUTES;
export type WriteRouteId = Extract<RouteId, `write.${string}`>;
export type PathParams = Readonly<Record<string, string | number>>;

const ID = /^[1-9]\d{0,15}$/;
const PLACEHOLDER = /\{([A-Za-z]+)\}/g;
const MAX_ECHO = 40;

/** Kind of each path parameter. Every placeholder used in ROUTES must appear here. */
export const PARAM_KINDS: Readonly<Record<string, "id" | readonly string[]>> = {
  idSite: "id",
  idUser: "id",
  widget: WIDGETS
};

export function getRoute(id: string): RouteDef | undefined {
  return Object.hasOwn(ROUTES, id) ? ROUTES[id as RouteId] : undefined;
}

/** Placeholder names of a route template, in order. */
export function placeholders(template: string): string[] {
  return Array.from(template.matchAll(PLACEHOLDER), (match) => match[1] as string);
}

const echo = (value: string | number): string => JSON.stringify(value).slice(0, MAX_ECHO);

function badParam(route: string, name: string, why: string): VrmError {
  return new VrmError("bad_request", { what: `Invalid path parameter ${name}`, why, route });
}

function encodeParam(route: string, name: string, value: string | number | undefined): string {
  if (value === undefined) throw badParam(route, name, "missing");
  const kind = PARAM_KINDS[name];
  const text = String(value);
  if (kind === "id") {
    if (!ID.test(text) || !Number.isSafeInteger(Number(text))) {
      throw badParam(route, name, `expected a positive integer id, got ${echo(value)}`);
    }
  } else if (!kind?.includes(text)) {
    throw badParam(route, name, `${echo(value)} is not an allowed value`);
  }
  return encodeURIComponent(text);
}

/** Expands a route template. Throws VrmError(bad_request) on any invalid or extra parameter. */
export function buildPath(route: RouteId, params: PathParams = {}): string {
  const template = ROUTES[route].path;
  const expected = new Set(placeholders(template));
  const extra = Object.keys(params).filter((name) => !expected.has(name));
  if (extra.length > 0) throw badParam(route, extra.join(","), "not a parameter of this route");
  return template.replace(PLACEHOLDER, (_match, name: string) => encodeParam(route, name, params[name]));
}

export type QueryValue = string | number | boolean | readonly (string | number)[] | undefined;
export type QueryInit = Readonly<Record<string, QueryValue>>;

/** Builds a query string. Arrays repeat the key (callers pass "attributeCodes[]" style keys). */
export function buildQuery(query: QueryInit = {}): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value as readonly (string | number)[]) search.append(key, String(item));
    } else {
      search.append(key, String(value));
    }
  }
  return search.toString();
}
