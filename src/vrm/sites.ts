/**
 * VRM_ALLOWED_SITES enforcement. Every branch fails closed: when in doubt, deny the request or
 * drop the data. A hygiene test (test/hygiene.test.ts) scans this file for pass-through returns.
 *
 * Keys are normalised the same way for requests and responses: strip a trailing "[]", remove
 * "_" and "-", lower-case. A *site-like* key contains "site" or "installation"; a *site-id* key
 * is one of SITE_ID_KEYS (idSite, site_id, siteIds, installationId, ...).
 *
 * Site ids: a positive safe integer, or a string of digits that parses to one ("0123" is 123).
 * Anything else ("12a", "", -1, 1.5, null, objects) is not a site id and never matches.
 *
 * Requests (enforceSitePolicy):
 * 1. A body nested deeper than MAX_REQUEST_DEPTH is rejected (bad_request).
 * 2. A site-like key in the query or anywhere in the body must be declared by the route's
 *    SitePolicy, allowlist or not.
 * 3. With an allowlist: routes with results "deny" are refused, and every declared value (path,
 *    query, body; scalars, arrays, comma lists) must be an allowed site id.
 *
 * Responses (filterSites, "filter" routes only):
 * 1. Declared record arrays: an element is kept only if it is an object whose site-id field is
 *    an allowed site id. A missing, unparseable or foreign id drops the element. A declared path
 *    that is not an array is replaced by [].
 * 2. Second line of defence, over the whole body: an object with a site-id key whose value is
 *    not an allowed site id is dropped; a site-id key holding a list keeps only allowed ids;
 *    anything deeper than MAX_RESPONSE_DEPTH is dropped.
 *
 * Runtime-agnostic: no Node imports.
 */
import { VrmError } from "./errors.js";
import type { QueryInit, RouteId, SitePolicy } from "./routes.js";

export const MAX_REQUEST_DEPTH = 8;
export const MAX_RESPONSE_DEPTH = 32;

/** Normalised names of keys whose value is a site id (or a list of them). */
export const SITE_ID_KEYS: ReadonlySet<string> = new Set([
  "idsite",
  "idsites",
  "siteid",
  "siteids",
  "installationid",
  "installationids",
  "idinstallation"
]);

export function normaliseKey(key: string): string {
  return key.replace(/\[\]$/, "").replace(/[_-]/g, "").toLowerCase();
}

export function isSiteKey(key: string): boolean {
  const normalised = normaliseKey(key);
  return normalised.includes("site") || normalised.includes("installation");
}

export function isSiteIdKey(key: string): boolean {
  return SITE_ID_KEYS.has(normaliseKey(key));
}

/** A site id, or undefined when the value is not one. */
export function parseSiteId(value: unknown): number | undefined {
  const parsed =
    typeof value === "number" ? value : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : Number.NaN;
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

const isAllowed = (value: unknown, allowed: ReadonlySet<number>): boolean => {
  const id = parseSiteId(value);
  return id !== undefined && allowed.has(id);
};

function denied(route: RouteId, why: string): VrmError {
  return new VrmError("site_not_allowed", { why, route });
}

/** Flattens a declared request value into candidate site ids (arrays and comma lists). */
function requestValues(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(requestValues);
  if (typeof value === "string") return value.split(",").map((part) => part.trim());
  return [value];
}

/** Collects [key, value] for site-like keys anywhere in a body. Throws when nested too deep. */
function bodySiteFields(route: RouteId, body: unknown, depth: number): [string, unknown][] {
  if (depth > MAX_REQUEST_DEPTH) {
    throw new VrmError("bad_request", {
      what: "Request body is nested too deeply",
      why: `more than ${MAX_REQUEST_DEPTH} levels`,
      route
    });
  }
  // fail-closed: a scalar has no keys, so it cannot carry an undeclared site field; depth was checked above.
  if (body === null || typeof body !== "object") return [];
  if (Array.isArray(body)) return body.flatMap((item: unknown) => bodySiteFields(route, item, depth + 1));
  return Object.entries(body).flatMap(([key, value]): [string, unknown][] => {
    const nested = bodySiteFields(route, value, depth + 1);
    return isSiteKey(key) ? [[key, value], ...nested] : nested;
  });
}

export interface SiteCheck {
  readonly route: RouteId;
  readonly policy: SitePolicy;
  readonly pathSite: string | number | undefined;
  readonly query: QueryInit | undefined;
  readonly body: unknown;
  readonly allowed: ReadonlySet<number> | undefined;
}

const declared = (list: readonly string[], key: string): boolean =>
  list.some((name) => normaliseKey(name) === normaliseKey(key));

/** Throws VrmError(site_not_allowed or bad_request) when the request may not be sent. */
export function enforceSitePolicy(check: SiteCheck): void {
  const { route, policy, allowed } = check;
  const values: unknown[] = [];
  if (check.pathSite !== undefined) values.push(check.pathSite);
  for (const [key, value] of Object.entries(check.query ?? {})) {
    if (value === undefined || !isSiteKey(key)) continue;
    if (!declared(policy.query, key))
      throw denied(route, `query parameter "${key}" may not carry a site id on this route`);
    values.push(value);
  }
  for (const [key, value] of bodySiteFields(route, check.body, 0)) {
    if (!declared(policy.body, key)) throw denied(route, `body field "${key}" may not carry a site id on this route`);
    values.push(value);
  }
  // fail-closed: without an allowlist there is nothing to compare against; undeclared keys were rejected above.
  if (allowed === undefined) return;
  if (policy.results === "deny") throw denied(route, "this route cannot be limited to VRM_ALLOWED_SITES");
  for (const value of values.flatMap(requestValues)) {
    if (!isAllowed(value, allowed))
      throw denied(route, `${JSON.stringify(value ?? null).slice(0, 40)} is not an allowed site id`);
  }
}

/** Sentinel for "remove this from its parent". */
const DROP = Symbol("drop");

function siteIdEntry(record: Record<string, unknown>): [string, unknown] | undefined {
  return Object.entries(record).find(([key]) => isSiteIdKey(key));
}

/** Generic deep scan (second line of defence). Returns DROP for anything that must go. */
function scrub(value: unknown, allowed: ReadonlySet<number>, depth: number): unknown {
  if (depth > MAX_RESPONSE_DEPTH) return DROP;
  // fail-closed: a scalar has no site-id key of its own; its parent object judged its key.
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item: unknown) => scrub(item, allowed, depth + 1)).filter((item) => item !== DROP);
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (isSiteIdKey(key)) {
      if (Array.isArray(item)) {
        out[key] = item.filter((id: unknown) => isAllowed(id, allowed));
        continue;
      }
      if (!isAllowed(item, allowed)) return DROP;
      out[key] = item;
      continue;
    }
    const scrubbed = scrub(item, allowed, depth + 1);
    if (scrubbed !== DROP) out[key] = scrubbed;
  }
  return out;
}

function keepRecord(item: unknown, allowed: ReadonlySet<number>): boolean {
  if (item === null || typeof item !== "object" || Array.isArray(item)) return false;
  const entry = siteIdEntry(item as Record<string, unknown>);
  return entry !== undefined && isAllowed(entry[1], allowed);
}

/** Applies a declared record path ("a.b.c") in place on a deep copy. */
function filterRecordPath(root: unknown, path: readonly string[], allowed: ReadonlySet<number>): void {
  let parent: unknown = root;
  for (const segment of path.slice(0, -1)) {
    // fail-closed: the declared path does not exist in this body; the generic scan still runs afterwards.
    if (parent === null || typeof parent !== "object") return;
    parent = (parent as Record<string, unknown>)[segment];
  }
  const last = path.at(-1) as string;
  // fail-closed: the declared array is absent; the generic scan still runs afterwards.
  if (parent === null || typeof parent !== "object" || !(last in parent)) return;
  const holder = parent as Record<string, unknown>;
  const records = holder[last];
  holder[last] = Array.isArray(records) ? records.filter((item: unknown) => keepRecord(item, allowed)) : [];
}

/**
 * Filters a "filter" route's response to the allowlist: declared record paths first, then the
 * generic scan. Returns null when the body itself must be dropped.
 */
export function filterSites(
  value: unknown,
  allowed: ReadonlySet<number>,
  recordPaths: readonly string[] = []
): unknown {
  const copy: unknown = structuredClone(value);
  for (const path of recordPaths) filterRecordPath(copy, path.split("."), allowed);
  const scrubbed = scrub(copy, allowed, 0);
  return scrubbed === DROP ? null : scrubbed;
}
