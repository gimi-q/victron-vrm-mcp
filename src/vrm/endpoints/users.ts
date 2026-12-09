/**
 * Users domain: VRM endpoint wrappers. One function per VRM operation; each validates the raw
 * response with a zod schema (getJson) so a VRM shape change becomes invalid_response, never a
 * crash or silent garbage. Schemas accept extra fields (VRM adds fields over time) but only keep
 * the fields declared here, so anything undeclared never reaches a DTO.
 *
 * Owner: B1-A.
 */
import * as z from "zod";
import type { VrmClient, VrmResponse } from "../http.js";

/** GET /users/me. Live demo shape: test/fixtures/users/me.json (2026-12-07). */
export const UsersMeResponse = z.object({
  success: z.literal(true),
  user: z.object({
    id: z.int().positive(),
    name: z.string(),
    email: z.string().nullish(),
    country: z.string().nullish(),
    idAccessToken: z.int().nullish(),
    accessLevel: z.int().nullish()
  })
});
export type UsersMeResponse = z.infer<typeof UsersMeResponse>;

export function getMe(vrm: VrmClient, signal?: AbortSignal): Promise<VrmResponse<UsersMeResponse>> {
  return vrm.getJson({ route: "users.me", signal }, UsersMeResponse);
}

/** The caller's idUser when given, else the one behind the token (one cached /users/me call). */
export async function resolveIdUser(vrm: VrmClient, idUser: number | undefined, signal?: AbortSignal): Promise<number> {
  return idUser ?? (await getMe(vrm, signal)).data.user.id;
}

const Tag = z.object({ name: z.string(), source: z.string().nullish() });

/**
 * One installation. The base fields are in every response; the rest only with extended=1
 * (test/fixtures/users/installations*.json, demo-live 2026-12-07). Numbers that VRM documents as
 * integers but has sent as strings elsewhere are accepted as either.
 */
export const InstallationRecord = z.object({
  idSite: z.int().positive(),
  name: z.string(),
  identifier: z.string().nullish(),
  timezone: z.string().nullish(),
  owner: z.boolean().nullish(),
  is_admin: z.boolean().nullish(),
  accessLevel: z.int().nullish(),
  pvMax: z.union([z.number(), z.string()]).nullish(),
  syscreated: z.union([z.number(), z.string()]).nullish(),
  alarm: z.boolean().nullish(),
  num_alarms: z.int().nullish(),
  last_timestamp: z.union([z.number(), z.string(), z.boolean()]).nullish(),
  /** A site without tags can come as a boolean instead of [] (demo site 722303, demo-live 2026-12-08). */
  tags: z.union([z.array(Tag), z.boolean().transform(() => null)]).nullish(),
  view_permissions: z.record(z.string(), z.unknown()).nullish()
});
export type InstallationRecord = z.infer<typeof InstallationRecord>;

export const InstallationsResponse = z.object({
  success: z.literal(true),
  records: z.array(InstallationRecord)
});
export type InstallationsResponse = z.infer<typeof InstallationsResponse>;

export interface ListInstallationsParams {
  readonly idUser: number;
  /** Only this site (VRM's idSite filter). */
  readonly idSite?: number | undefined;
  /** Ask VRM for the extended fields (last seen, alarms, tags, permissions). */
  readonly extended?: boolean | undefined;
}

/** GET /users/{idUser}/installations[?extended=1][&idSite=]. */
export function listInstallations(
  vrm: VrmClient,
  params: ListInstallationsParams,
  signal?: AbortSignal
): Promise<VrmResponse<InstallationsResponse>> {
  return vrm.getJson(
    {
      route: "users.installations",
      params: { idUser: params.idUser },
      query: { extended: params.extended === true ? 1 : undefined, idSite: params.idSite },
      signal
    },
    InstallationsResponse
  );
}

/**
 * GET /users/{idUser}/search. Live shape: test/fixtures/users/search.json. The count, total, page
 * and pages fields are not declared: under VRM_ALLOWED_SITES the core filters results but not
 * those counters, so they would leak how many sites exist outside the allowlist.
 */
export const SearchResponse = z.object({
  success: z.literal(true),
  results: z.array(
    z.object({
      site_id: z.int().positive(),
      site_identifier: z.string().nullish(),
      site_name: z.string().nullish()
    })
  )
});
export type SearchResponse = z.infer<typeof SearchResponse>;

export function searchInstallations(
  vrm: VrmClient,
  params: { readonly idUser: number; readonly query: string },
  signal?: AbortSignal
): Promise<VrmResponse<SearchResponse>> {
  return vrm.getJson(
    { route: "users.search", params: { idUser: params.idUser }, query: { query: params.query }, signal },
    SearchResponse
  );
}

/**
 * POST /users/{idUser}/get-site-id: the idSite of an installation from its portal id (VRM's
 * "installation identifier"). A read-only lookup. The spec types site_id as a string; a number is
 * accepted too, and anything that is not a positive integer id is invalid_response.
 */
export const GetSiteIdResponse = z.object({
  success: z.literal(true),
  records: z.object({
    site_id: z
      .union([
        z.int().positive(),
        z
          .string()
          .regex(/^[1-9]\d{0,15}$/)
          .transform(Number)
      ])
      .pipe(z.int().positive())
  })
});
export type GetSiteIdResponse = z.output<typeof GetSiteIdResponse>;

export function getSiteId(
  vrm: VrmClient,
  params: { readonly idUser: number; readonly identifier: string },
  signal?: AbortSignal
): Promise<VrmResponse<GetSiteIdResponse>> {
  return vrm.getJson(
    {
      route: "users.getSiteId",
      params: { idUser: params.idUser },
      body: { installation_identifier: params.identifier },
      signal
    },
    GetSiteIdResponse
  );
}

/**
 * Requests this server can send right now without waiting, for the token in use. Only the real
 * core (VrmHttp) tracks this; any other client (a test double) yields null.
 */
export async function rateHeadroom(vrm: VrmClient): Promise<number | null> {
  const probe = (vrm as Partial<{ rateHeadroom: () => Promise<number> }>).rateHeadroom;
  return typeof probe === "function" ? await probe.call(vrm) : null;
}
