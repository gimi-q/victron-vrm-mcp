/**
 * Site ids outside tools: argument checks, idSite completion and the compact site card behind
 * vrm://installations/{idSite}.
 *
 * - checkSiteId fails closed: anything that is not a positive integer id is bad_request, and an id
 *   outside VRM_ALLOWED_SITES is site_not_allowed before any VRM request is sent.
 * - Completion reads the installation list through the shared VRM core, whose cache is keyed by a
 *   hash of the token (2 minutes for this route), so per-request credentials never share
 *   suggestions. The allowlist is applied again here, on top of the core's response filter. The
 *   SDK sends at most 100 values and reports the total and hasMore.
 * - The site card reuses the installation DTO and adds data age: a site whose last data is older
 *   than STALE_AFTER_S (the diagnostics default, two GX logging intervals) is flagged stale.
 *
 * Runtime-agnostic: no Node imports.
 */
import * as z from "zod";
import { DEFAULT_STALE_AFTER_S } from "../dto/diagnostics.js";
import { InstallationDto, toInstallationDto } from "../dto/users.js";
import { getMe, listInstallations } from "../vrm/endpoints/users.js";
import { VrmError, isVrmError } from "../vrm/errors.js";
import { parseSiteId } from "../vrm/sites.js";
import { isEnabled } from "./context.js";
import type { ExtrasContext } from "./context.js";
import type { InstallationRecord } from "../vrm/endpoints/users.js";
import type { VrmClient } from "../vrm/http.js";

export const STALE_AFTER_S = DEFAULT_STALE_AFTER_S;

/** Parses a site id argument and applies the allowlist. Throws VrmError. */
export function checkSiteId(value: unknown, allowed: ReadonlySet<number> | undefined): number {
  const id = parseSiteId(value);
  if (id === undefined) {
    throw new VrmError("bad_request", {
      what: "Invalid idSite",
      why: `${JSON.stringify(value ?? null).slice(0, 40)} is not a positive integer site id`,
      hint: "Use an idSite from vrm_list_installations."
    });
  }
  if (allowed !== undefined && !allowed.has(id)) {
    throw new VrmError("site_not_allowed", { why: `${id} is not an allowed site id` });
  }
  return id;
}

export interface SiteOption {
  readonly idSite: number;
  readonly name: string;
}

/**
 * Suggestions for a partly typed idSite, as strings sorted by id. Digits match the start of the
 * id; any other text matches the site name, ignoring case. Sites outside the allowlist never appear.
 */
export function suggestSiteIds(
  sites: readonly SiteOption[],
  partial: string,
  allowed: ReadonlySet<number> | undefined
): string[] {
  const needle = partial.trim().toLowerCase();
  const byId = /^\d*$/.test(needle);
  return sites
    .filter((site) => allowed === undefined || allowed.has(site.idSite))
    .filter((site) => (byId ? String(site.idSite).startsWith(needle) : site.name.toLowerCase().includes(needle)))
    .map((site) => site.idSite)
    .toSorted((a, b) => a - b)
    .map(String);
}

/** The token's installations; one site with the extended fields when idSite is given. */
async function installations(
  vrm: VrmClient,
  idSite: number | undefined,
  signal: AbortSignal | undefined
): Promise<readonly InstallationRecord[]> {
  const me = await getMe(vrm, signal);
  const extended = idSite !== undefined;
  return (await listInstallations(vrm, { idUser: me.data.user.id, idSite, extended }, signal)).data.records;
}

/**
 * idSite completion. Completion is a typing aid, so a VRM failure (no token, 401, rate limit)
 * yields no suggestions instead of an error; it is logged with its code.
 */
export async function completeSiteIds(context: ExtrasContext, partial: string): Promise<string[]> {
  const { vrm, logger } = context.host.deps;
  try {
    return suggestSiteIds(await installations(vrm, undefined, undefined), partial, context.allowedSites);
  } catch (error) {
    if (!isVrmError(error)) throw error;
    logger.warn("idSite completion failed", { code: error.code });
    return [];
  }
}

// ---------------------------------------------------------------------------------------------
// Site card
// ---------------------------------------------------------------------------------------------

export const SiteCardDto = InstallationDto.extend({
  ageS: z.int().nullable().describe("Seconds since lastSeen"),
  stale: z.boolean().describe("True when ageS exceeds staleAfterS or lastSeen is unknown"),
  staleAfterS: z.int(),
  tools: z.array(z.string()).describe("Enabled tools that take this site as idSite")
});
export type SiteCardDto = z.infer<typeof SiteCardDto>;

/** Enabled tools whose input has an idSite field, sorted by name. */
export function siteTools(context: ExtrasContext): string[] {
  return context.host.queued
    .filter((def) => isEnabled(context, def.name) && "idSite" in def.input.shape)
    .map((def) => def.name)
    .toSorted();
}

export function toSiteCard(record: InstallationRecord, nowMs: number, tools: readonly string[]): SiteCardDto {
  const base = toInstallationDto(record, true);
  const ageS = base.lastSeen === null ? null : Math.max(0, Math.floor((nowMs - Date.parse(base.lastSeen)) / 1000));
  return {
    ...base,
    ageS,
    stale: ageS === null || ageS > STALE_AFTER_S,
    staleAfterS: STALE_AFTER_S,
    tools: [...tools]
  };
}

/** Reads one site through `vrm` (a recording client, for provenance). Undefined when VRM has no such site. */
export async function readSiteCard(
  context: ExtrasContext,
  vrm: VrmClient,
  idSite: number,
  signal: AbortSignal | undefined
): Promise<SiteCardDto | undefined> {
  const record = (await installations(vrm, idSite, signal)).find((item) => item.idSite === idSite);
  return record === undefined ? undefined : toSiteCard(record, context.now(), siteTools(context));
}
