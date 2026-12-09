/**
 * Fleet-admin endpoints (toolset admin-readonly): who has access, pending invites, teams and
 * installation groups, access tokens (never their values) and the data-attribute fleet search.
 * See src/vrm/endpoints/users.ts for the conventions. Owner: B1-A (B2-G adds composites).
 *
 * Secrets: the invites response carries invite keys and the token list could carry a token value
 * if VRM ever added one. Neither field is declared below, so zod drops them before any DTO runs.
 */
import * as z from "zod";
import type { VrmClient, VrmResponse } from "../http.js";

/** VRM sends some numbers as strings (ids and Unix times in the token list). */
const NumberLike = z.union([z.number(), z.string()]);

/** GET /installations/{idSite}/users (spec 2026-12-07; the demo token gets 403). */
export const InstallationUsersResponse = z.object({
  success: z.literal(true),
  users: z
    .array(
      z.object({
        idUser: z.int(),
        name: z.string().nullish(),
        email: z.string().nullish(),
        accessLevel: z.int().nullish()
      })
    )
    .nullish(),
  invites: z
    .array(
      z.object({
        idInvite: z.int(),
        name: z.string().nullish(),
        email: z.string().nullish(),
        accessLevel: z.int().nullish(),
        created: NumberLike.nullish()
      })
    )
    .nullish(),
  pending: z.array(z.object({ idUser: z.int(), name: z.string().nullish(), email: z.string().nullish() })).nullish(),
  userGroups: z
    .array(z.object({ idUserGroup: z.int(), name: z.string().nullish(), accessLevel: z.int().nullish() }))
    .nullish(),
  siteGroups: z
    .array(
      z.object({
        idSiteGroup: z.int(),
        name: z.string().nullish(),
        idOwner: z.int().nullish(),
        adminName: z.string().nullish()
      })
    )
    .nullish()
});
export type InstallationUsersResponse = z.infer<typeof InstallationUsersResponse>;

export function getInstallationUsers(
  vrm: VrmClient,
  idSite: number,
  signal?: AbortSignal
): Promise<VrmResponse<InstallationUsersResponse>> {
  return vrm.getJson({ route: "installations.users", params: { idSite }, signal }, InstallationUsersResponse);
}

const GroupInvite = z.object({
  personalMessage: z.string().nullish(),
  inviterName: z.string().nullish(),
  inviteTimestamp: NumberLike.nullish()
});
const AccessRequest = z.object({
  idUser: z.int().nullish(),
  inviteeName: z.string().nullish(),
  inviteTimestamp: NumberLike.nullish()
});

/**
 * GET /users/{idUser}/invites. Spec 2026-12-07 plus the live demo response, which also has
 * transfersIncoming and transferOutcomes (undocumented; only their length is used).
 */
export const InvitesResponse = z.object({
  success: z.literal(true),
  data: z.object({
    invitesSiteGroups: z
      .array(GroupInvite.extend({ idSiteGroup: z.int(), siteGroupName: z.string().nullish() }))
      .nullish(),
    invitesUserGroups: z
      .array(GroupInvite.extend({ idUserGroup: z.int(), userGroupName: z.string().nullish() }))
      .nullish(),
    requestsUserGroups: z
      .array(AccessRequest.extend({ idUserGroup: z.int(), userGroupName: z.string().nullish() }))
      .nullish(),
    requestsInstallations: z
      .array(AccessRequest.extend({ idSite: z.int(), installationName: z.string().nullish() }))
      .nullish(),
    transfersIncoming: z.array(z.unknown()).nullish(),
    transferOutcomes: z.array(z.unknown()).nullish()
  })
});
export type InvitesResponse = z.infer<typeof InvitesResponse>;

export function getInvites(
  vrm: VrmClient,
  idUser: number,
  signal?: AbortSignal
): Promise<VrmResponse<InvitesResponse>> {
  return vrm.getJson({ route: "users.invites", params: { idUser }, signal }, InvitesResponse);
}

/** GET /users/{idUser}/groups-overview (spec 2026-12-07; the demo token gets 403). */
export const GroupsOverviewResponse = z.object({
  success: z.literal(true),
  teams: z.array(
    z.object({
      id: z.int(),
      name: z.string().nullish(),
      isAdmin: z.boolean().nullish(),
      isOwner: z.boolean().nullish(),
      siteIds: z.array(z.int()).nullish(),
      directSiteCount: z.int().nullish(),
      memberCount: z.int().nullish()
    })
  ),
  installationGroups: z.array(
    z.object({
      id: z.int(),
      name: z.string().nullish(),
      groupType: z.string().nullish(),
      isOwner: z.boolean().nullish(),
      isDirectUser: z.boolean().nullish(),
      isAdmin: z.boolean().nullish(),
      viaTeams: z
        .array(z.object({ id: z.int(), name: z.string().nullish(), isAdmin: z.boolean().nullish() }))
        .nullish(),
      siteIds: z.array(z.int()).nullish(),
      directUserCount: z.int().nullish(),
      teamUserCount: z.int().nullish()
    })
  )
});
export type GroupsOverviewResponse = z.infer<typeof GroupsOverviewResponse>;

export function getGroupsOverview(
  vrm: VrmClient,
  idUser: number,
  signal?: AbortSignal
): Promise<VrmResponse<GroupsOverviewResponse>> {
  return vrm.getJson({ route: "users.groupsOverview", params: { idUser }, signal }, GroupsOverviewResponse);
}

/** GET /users/{idUser}/accesstokens: token details without the token itself (spec 2026-12-07). */
export const AccessTokensResponse = z.object({
  success: z.literal(true),
  tokens: z.array(
    z.object({
      idAccessToken: NumberLike,
      name: z.string().nullish(),
      scope: z.string().nullish(),
      createdOn: NumberLike.nullish(),
      expires: NumberLike.nullish()
    })
  )
});
export type AccessTokensResponse = z.infer<typeof AccessTokensResponse>;

export function listAccessTokens(
  vrm: VrmClient,
  idUser: number,
  signal?: AbortSignal
): Promise<VrmResponse<AccessTokensResponse>> {
  return vrm.getJson({ route: "users.accessTokens", params: { idUser }, signal }, AccessTokensResponse);
}

/**
 * GET /installation-data-attributes (spec 2026-12-07). Records are loose: VRM adds one
 * value_<code> key per attribute in the query. num_records (the match total before paging) is not
 * declared: under VRM_ALLOWED_SITES the core filters records but not that count, so it would leak
 * how many sites exist outside the allowlist.
 */
export const DataAttributeSearchResponse = z.object({
  success: z.literal(true),
  records: z.array(
    z.looseObject({
      idSite: z.int().positive(),
      description: z.string().nullish(),
      lastTimestamp: NumberLike.nullish()
    })
  ),
  attributes: z.array(
    z.object({
      idDataAttribute: z.int(),
      code: z.string(),
      dataType: z.string().nullish(),
      formatWithUnit: z.string().nullish()
    })
  )
});
export type DataAttributeSearchResponse = z.infer<typeof DataAttributeSearchResponse>;

export interface DataAttributeSearchParams {
  readonly query: string;
  readonly page?: number | undefined;
  readonly count?: number | undefined;
}

export function searchByDataAttributes(
  vrm: VrmClient,
  params: DataAttributeSearchParams,
  signal?: AbortSignal
): Promise<VrmResponse<DataAttributeSearchResponse>> {
  return vrm.getJson(
    {
      route: "installationDataAttributes.search",
      query: { query: params.query, page: params.page, count: params.count },
      signal
    },
    DataAttributeSearchResponse
  );
}
