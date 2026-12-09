/**
 * Users domain DTOs: what tools return, not what VRM sends. Field names carry units where they
 * have one; personal data follows ADR-005; times follow ADR-006. Owner: B1-A.
 */
import * as z from "zod";
import { localIsoOrNull, zoneOrUtc } from "../time.js";
import { TOOLSET_NAMES } from "../toolsets.js";
import { emailOrMasked } from "./pii.js";
import type { ToolsetName } from "../toolsets.js";
import type { InstallationRecord, SearchResponse, UsersMeResponse } from "../vrm/endpoints/users.js";

// ---------------------------------------------------------------------------------------------
// Shared helpers (also used by the installations and fleet DTOs)
// ---------------------------------------------------------------------------------------------

/** VRM access levels (spec: 0 = monitoring, 1 = full control, 2 = technician). */
export const ACCESS_LEVELS = ["monitoring", "full_control", "technician"] as const;
export const AccessLevelName = z.enum(ACCESS_LEVELS).nullable();

export function accessLevelName(level: number | null | undefined): (typeof ACCESS_LEVELS)[number] | null {
  return ACCESS_LEVELS[level ?? -1] ?? null;
}

// ---------------------------------------------------------------------------------------------
// vrm_get_user_me
// ---------------------------------------------------------------------------------------------

export const UserMeDto = z.object({
  idUser: z.int().positive().describe("Pass as idUser to installation tools"),
  name: z.string(),
  email: z.string().nullable().describe("Masked (d***@example.com) unless VRM_EXPOSE_PII=1"),
  country: z.string().nullable(),
  accessLevel: z.int().nullable(),
  idAccessToken: z.int().nullable().describe("Token in use; null for demo or Bearer logins")
});
export type UserMeDto = z.infer<typeof UserMeDto>;

export function toUserMeDto(raw: UsersMeResponse, options: { readonly exposePii: boolean }): UserMeDto {
  const { user } = raw;
  return {
    idUser: user.id,
    name: user.name,
    email: emailOrMasked(user.email, options.exposePii),
    country: user.country ?? null,
    accessLevel: user.accessLevel ?? null,
    idAccessToken: user.idAccessToken ?? null
  };
}

// ---------------------------------------------------------------------------------------------
// vrm_list_installations
// ---------------------------------------------------------------------------------------------

export const InstallationDto = z.object({
  idSite: z.int(),
  name: z.string(),
  identifier: z.string().nullable().describe("Portal id of the GX device"),
  timezone: z.string().nullable(),
  owner: z.boolean().nullable(),
  accessLevel: z.int().nullable().describe("0 monitoring, 1 full control, 2 technician"),
  lastSeen: z.string().nullable().describe("Last data received, in the site's timezone"),
  activeAlarms: z.int().nullable(),
  tags: z.array(z.string()).nullable()
});
export type InstallationDto = z.infer<typeof InstallationDto>;

export const InstallationListDto = z.object({
  idUser: z.int(),
  count: z.int(),
  installations: z.array(InstallationDto)
});
export type InstallationListDto = z.infer<typeof InstallationListDto>;

export function toInstallationDto(record: InstallationRecord, extended: boolean): InstallationDto {
  return {
    idSite: record.idSite,
    name: record.name,
    identifier: record.identifier ?? null,
    timezone: record.timezone ?? null,
    owner: record.owner ?? null,
    accessLevel: record.accessLevel ?? null,
    lastSeen: extended ? localIsoOrNull(record.last_timestamp, zoneOrUtc(record.timezone)) : null,
    activeAlarms: extended ? (record.num_alarms ?? null) : null,
    tags: extended ? (record.tags?.map((tag) => tag.name) ?? null) : null
  };
}

export function toInstallationListDto(
  records: readonly InstallationRecord[],
  options: { readonly idUser: number; readonly extended: boolean }
): InstallationListDto {
  return {
    idUser: options.idUser,
    count: records.length,
    installations: records.map((record) => toInstallationDto(record, options.extended))
  };
}

// ---------------------------------------------------------------------------------------------
// vrm_search_user_installations
// ---------------------------------------------------------------------------------------------

export const SearchResultDto = z.object({
  query: z.string(),
  count: z.int(),
  results: z.array(z.object({ idSite: z.int(), identifier: z.string().nullable(), name: z.string().nullable() }))
});
export type SearchResultDto = z.infer<typeof SearchResultDto>;

/** VRM's highlight markup is dropped: it repeats the name with HTML tags. */
export function toSearchResultDto(raw: SearchResponse, query: string): SearchResultDto {
  return {
    query,
    count: raw.results.length,
    results: raw.results.map((result) => ({
      idSite: result.site_id,
      identifier: result.site_identifier ?? null,
      name: result.site_name ?? null
    }))
  };
}

// ---------------------------------------------------------------------------------------------
// vrm_capabilities
// ---------------------------------------------------------------------------------------------

export const CapabilitiesDto = z.object({
  account: z.object({
    idUser: z.int(),
    name: z.string(),
    accessLevel: z.int().nullable(),
    idAccessToken: z.int().nullable()
  }),
  toolsets: z.array(z.string()),
  toolCount: z.int(),
  rateHeadroom: z.int().nullable(),
  siteCount: z.int(),
  sitesTruncated: z.boolean().describe("sites is cut at maxSites"),
  sites: z.array(
    z.object({
      idSite: z.int(),
      name: z.string(),
      accessLevel: AccessLevelName,
      permissions: z.array(z.string()).describe("Granted VRM view permissions")
    })
  )
});
export type CapabilitiesDto = z.infer<typeof CapabilitiesDto>;

export interface CapabilitiesInput {
  readonly me: UsersMeResponse;
  readonly installations: readonly InstallationRecord[];
  readonly toolsets: readonly string[];
  readonly toolCount: number;
  readonly headroom: number | null;
  readonly maxSites: number;
}

/**
 * Toolsets that have at least one enabled tool, in canonical order, and the enabled tool count.
 * Before tools are finalized nothing is enabled.
 */
export function enabledToolsets(
  defs: readonly { readonly name: string; readonly toolset: ToolsetName }[],
  enabled: ReadonlySet<string> | undefined
): { toolsets: ToolsetName[]; toolCount: number } {
  const active = new Set(defs.filter((def) => enabled?.has(def.name) === true).map((def) => def.toolset));
  return { toolsets: TOOLSET_NAMES.filter((name) => active.has(name)), toolCount: enabled?.size ?? 0 };
}

/** Granted permission names, sorted, from VRM's view_permissions map (true values only). */
export function grantedPermissions(permissions: Readonly<Record<string, unknown>> | null | undefined): string[] {
  return Object.entries(permissions ?? {})
    .filter(([, value]) => value === true)
    .map(([key]) => key)
    .toSorted();
}

export function toCapabilitiesDto(input: CapabilitiesInput): CapabilitiesDto {
  const { user } = input.me;
  return {
    account: {
      idUser: user.id,
      name: user.name,
      accessLevel: user.accessLevel ?? null,
      idAccessToken: user.idAccessToken ?? null
    },
    toolsets: [...input.toolsets],
    toolCount: input.toolCount,
    rateHeadroom: input.headroom,
    siteCount: input.installations.length,
    sitesTruncated: input.installations.length > input.maxSites,
    sites: input.installations.slice(0, input.maxSites).map((record) => ({
      idSite: record.idSite,
      name: record.name,
      accessLevel: accessLevelName(record.accessLevel),
      permissions: grantedPermissions(record.view_permissions)
    }))
  };
}
