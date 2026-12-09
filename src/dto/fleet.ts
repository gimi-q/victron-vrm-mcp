/**
 * Fleet-admin DTOs (toolset admin-readonly). Everything here can describe other people, so:
 * - names and emails go through src/dto/pii.ts (masked unless VRM_EXPOSE_PII=1);
 * - free-text invite messages are withheld unless VRM_EXPOSE_PII=1;
 * - secrets are never mapped: invite keys and token values are not even parsed (see the
 *   endpoint schemas), and these DTOs have no field that could hold them;
 * - location attributes in the data-attribute search follow VRM_LOCATION_PRECISION.
 * Owner: B1-A (B2-G adds composites).
 */
import * as z from "zod";
import { localIsoOrNull } from "../time.js";
import { VrmError } from "../vrm/errors.js";
import { isLocationAttribute } from "./location.js";
import { emailOrMasked, nameOrMasked, textOrWithheld } from "./pii.js";
import { AccessLevelName, accessLevelName } from "./users.js";
import type { ToolConfig } from "../registry.js";
import type {
  AccessTokensResponse,
  DataAttributeSearchResponse,
  GroupsOverviewResponse,
  InstallationUsersResponse,
  InvitesResponse
} from "../vrm/endpoints/fleet.js";

type Privacy = Pick<ToolConfig, "exposePii">;

const list = <T>(items: readonly T[] | null | undefined): readonly T[] => items ?? [];

// ---------------------------------------------------------------------------------------------
// vrm_list_installation_users
// ---------------------------------------------------------------------------------------------

export const InstallationUsersDto = z.object({
  idSite: z.int(),
  timeZone: z.string(),
  people: z.array(
    z.object({
      kind: z.enum(["user", "invite", "request"]).describe("Has access, invited, or asked for access"),
      id: z.int().describe("idUser, or idInvite for an invite"),
      name: z.string().nullable(),
      email: z.string().nullable(),
      accessLevel: AccessLevelName,
      invitedAt: z.string().nullable()
    })
  ),
  groups: z.array(
    z.object({
      kind: z.enum(["team", "site_group"]),
      id: z.int(),
      name: z.string().nullable(),
      accessLevel: AccessLevelName,
      adminName: z.string().nullable()
    })
  )
});
export type InstallationUsersDto = z.infer<typeof InstallationUsersDto>;

export function toInstallationUsersDto(
  raw: InstallationUsersResponse,
  idSite: number,
  { exposePii }: Privacy
): InstallationUsersDto {
  const person = (name: string | null | undefined, email: string | null | undefined) => ({
    name: nameOrMasked(name, exposePii),
    email: emailOrMasked(email, exposePii)
  });
  return {
    idSite,
    timeZone: "UTC",
    people: [
      ...list(raw.users).map((user) => ({
        kind: "user" as const,
        id: user.idUser,
        ...person(user.name, user.email),
        accessLevel: accessLevelName(user.accessLevel),
        invitedAt: null
      })),
      ...list(raw.invites).map((invite) => ({
        kind: "invite" as const,
        id: invite.idInvite,
        ...person(invite.name, invite.email),
        accessLevel: accessLevelName(invite.accessLevel),
        invitedAt: localIsoOrNull(invite.created, "UTC")
      })),
      ...list(raw.pending).map((pending) => ({
        kind: "request" as const,
        id: pending.idUser,
        ...person(pending.name, pending.email),
        accessLevel: null,
        invitedAt: null
      }))
    ],
    groups: [
      ...list(raw.userGroups).map((group) => ({
        kind: "team" as const,
        id: group.idUserGroup,
        name: group.name ?? null,
        accessLevel: accessLevelName(group.accessLevel),
        adminName: null
      })),
      ...list(raw.siteGroups).map((group) => ({
        kind: "site_group" as const,
        id: group.idSiteGroup,
        name: group.name ?? null,
        accessLevel: null,
        adminName: nameOrMasked(group.adminName, exposePii)
      }))
    ]
  };
}

// ---------------------------------------------------------------------------------------------
// vrm_list_user_invites
// ---------------------------------------------------------------------------------------------

export const INVITE_KINDS = ["site_group_invite", "team_invite", "team_join_request", "site_access_request"] as const;

export const InvitesDto = z.object({
  idUser: z.int(),
  timeZone: z.string(),
  items: z.array(
    z.object({
      kind: z.enum(INVITE_KINDS),
      id: z.int().describe("idSiteGroup, idUserGroup or idSite, per kind"),
      name: z.string().nullable(),
      person: z.string().nullable().describe("Inviter or requester"),
      idUser: z.int().nullable().describe("Requester id"),
      message: z.string().nullable(),
      at: z.string().nullable()
    })
  ),
  incomingTransfers: z.int(),
  transferOutcomes: z.int()
});
export type InvitesDto = z.infer<typeof InvitesDto>;

export function toInvitesDto(raw: InvitesResponse, idUser: number, { exposePii }: Privacy): InvitesDto {
  const { data } = raw;
  return {
    idUser,
    timeZone: "UTC",
    items: [
      ...list(data.invitesSiteGroups).map((invite) => ({
        kind: "site_group_invite" as const,
        id: invite.idSiteGroup,
        name: invite.siteGroupName ?? null,
        person: nameOrMasked(invite.inviterName, exposePii),
        idUser: null,
        message: textOrWithheld(invite.personalMessage, exposePii),
        at: localIsoOrNull(invite.inviteTimestamp, "UTC")
      })),
      ...list(data.invitesUserGroups).map((invite) => ({
        kind: "team_invite" as const,
        id: invite.idUserGroup,
        name: invite.userGroupName ?? null,
        person: nameOrMasked(invite.inviterName, exposePii),
        idUser: null,
        message: textOrWithheld(invite.personalMessage, exposePii),
        at: localIsoOrNull(invite.inviteTimestamp, "UTC")
      })),
      ...list(data.requestsUserGroups).map((request) => ({
        kind: "team_join_request" as const,
        id: request.idUserGroup,
        name: request.userGroupName ?? null,
        person: nameOrMasked(request.inviteeName, exposePii),
        idUser: request.idUser ?? null,
        message: null,
        at: localIsoOrNull(request.inviteTimestamp, "UTC")
      })),
      ...list(data.requestsInstallations).map((request) => ({
        kind: "site_access_request" as const,
        id: request.idSite,
        name: request.installationName ?? null,
        person: nameOrMasked(request.inviteeName, exposePii),
        idUser: request.idUser ?? null,
        message: null,
        at: localIsoOrNull(request.inviteTimestamp, "UTC")
      }))
    ],
    incomingTransfers: list(data.transfersIncoming).length,
    transferOutcomes: list(data.transferOutcomes).length
  };
}

// ---------------------------------------------------------------------------------------------
// vrm_list_groups
// ---------------------------------------------------------------------------------------------

export const GroupsDto = z.object({
  idUser: z.int(),
  groups: z.array(
    z.object({
      kind: z.enum(["team", "installation_group", "microgrid"]),
      id: z.int(),
      name: z.string().nullable(),
      role: z.enum(["owner", "admin", "member"]),
      siteIds: z.array(z.int()),
      memberCount: z.int().nullable(),
      viaTeamIds: z.array(z.int()).describe("Teams giving access to this group")
    })
  )
});
export type GroupsDto = z.infer<typeof GroupsDto>;

export function roleOf(flags: {
  readonly isOwner?: boolean | null | undefined;
  readonly isAdmin?: boolean | null | undefined;
}): "owner" | "admin" | "member" {
  if (flags.isOwner === true) return "owner";
  return flags.isAdmin === true ? "admin" : "member";
}

/** Sum of the counts VRM sent; null when it sent none. */
export function sumOrNull(...counts: readonly (number | null | undefined)[]): number | null {
  const present = counts.filter((count): count is number => typeof count === "number");
  return present.length === 0 ? null : present.reduce((total, count) => total + count, 0);
}

export function toGroupsDto(raw: GroupsOverviewResponse, idUser: number): GroupsDto {
  return {
    idUser,
    groups: [
      ...raw.teams.map((team) => ({
        kind: "team" as const,
        id: team.id,
        name: team.name ?? null,
        role: roleOf(team),
        siteIds: [...list(team.siteIds)],
        memberCount: team.memberCount ?? null,
        viaTeamIds: []
      })),
      ...raw.installationGroups.map((group) => ({
        kind: group.groupType === "microgrid" ? ("microgrid" as const) : ("installation_group" as const),
        id: group.id,
        name: group.name ?? null,
        role: roleOf(group),
        siteIds: [...list(group.siteIds)],
        memberCount: sumOrNull(group.directUserCount, group.teamUserCount),
        viaTeamIds: list(group.viaTeams).map((team) => team.id)
      }))
    ]
  };
}

// ---------------------------------------------------------------------------------------------
// vrm_list_access_tokens
// ---------------------------------------------------------------------------------------------

export const AccessTokensDto = z.object({
  idUser: z.int(),
  timeZone: z.string(),
  tokens: z.array(
    z.object({
      id: z.int().nullable(),
      name: z.string().nullable(),
      scope: z.string().nullable(),
      createdAt: z.string().nullable(),
      expiresAt: z.string().nullable().describe("null: never expires"),
      inUse: z.boolean().describe("The token this server uses")
    })
  )
});
export type AccessTokensDto = z.infer<typeof AccessTokensDto>;

function intOrNull(value: number | string): number | null {
  const number = typeof value === "number" ? value : /^\d+$/.test(value) ? Number(value) : Number.NaN;
  return Number.isSafeInteger(number) ? number : null;
}

export function toAccessTokensDto(
  raw: AccessTokensResponse,
  idUser: number,
  tokenInUse: number | null | undefined
): AccessTokensDto {
  return {
    idUser,
    timeZone: "UTC",
    tokens: raw.tokens.map((token) => {
      const id = intOrNull(token.idAccessToken);
      return {
        id,
        name: token.name ?? null,
        scope: token.scope ?? null,
        createdAt: localIsoOrNull(token.createdOn, "UTC"),
        expiresAt: localIsoOrNull(token.expires, "UTC"),
        inUse: id !== null && id === tokenInUse
      };
    })
  };
}

// ---------------------------------------------------------------------------------------------
// vrm_search_installations_by_attribute
// ---------------------------------------------------------------------------------------------

const VALUE_PREFIX = "value_";

const AttributeValue = z.union([z.string(), z.number(), z.null()]);

export const AttributeSearchDto = z.object({
  query: z.string(),
  timeZone: z.string(),
  page: z.int(),
  count: z.int().describe("Sites in this page; a full page means there may be more"),
  formats: z.record(z.string(), z.string().nullable()).describe("VRM format string with unit, per code"),
  withheldCodes: z.array(z.string()).describe("Location codes hidden by VRM_LOCATION_PRECISION"),
  sites: z.array(
    z.object({
      idSite: z.int(),
      name: z.string().nullable(),
      lastSeenAt: z.string().nullable(),
      values: z.record(z.string(), AttributeValue)
    })
  )
});
export type AttributeSearchDto = z.infer<typeof AttributeSearchDto>;

function scalarOrNull(value: unknown): string | number | null {
  return typeof value === "string" || Number.isFinite(value) ? (value as string | number) : null;
}

export function toAttributeSearchDto(
  raw: DataAttributeSearchResponse,
  request: { readonly query: string; readonly page: number },
  { locationPrecision }: Pick<ToolConfig, "locationPrecision">
): AttributeSearchDto {
  assertResultAllowed(request.query, raw.attributes, { locationPrecision });
  const exact = locationPrecision === "exact";
  const withheld = new Set(
    exact
      ? []
      : raw.attributes
          .filter((attribute) => isLocationAttribute(attribute.code, attribute.formatWithUnit))
          .map((attribute) => attribute.code)
  );
  const hidden = (code: string): boolean => !exact && (withheld.has(code) || isLocationAttribute(code));
  const sites = raw.records.map((record) => {
    const values: Record<string, string | number | null> = {};
    for (const [key, value] of Object.entries(record)) {
      if (!key.startsWith(VALUE_PREFIX)) continue;
      const code = key.slice(VALUE_PREFIX.length);
      if (code === "") continue;
      if (hidden(code)) {
        withheld.add(code);
        continue;
      }
      values[code] = scalarOrNull(value);
    }
    return {
      idSite: record.idSite,
      name: record.description ?? null,
      lastSeenAt: localIsoOrNull(record.lastTimestamp, "UTC"),
      values
    };
  });
  return {
    query: request.query,
    timeZone: "UTC",
    page: request.page,
    count: sites.length,
    formats: Object.fromEntries(raw.attributes.map((attribute) => [attribute.code, attribute.formatWithUnit ?? null])),
    withheldCodes: [...withheld].toSorted(),
    sites
  };
}

// ---------------------------------------------------------------------------------------------
// Query grammar (fail closed)
// ---------------------------------------------------------------------------------------------

/** Most conditions VRM accepts in one query (spec: "up to 5"). */
export const MAX_CONDITIONS = 5;

const CODE = "[A-Za-z][A-Za-z0-9_]*";
const SCALAR = '-?\\d+(?:\\.\\d+)?|"[A-Za-z0-9 ._:+-]*"';
const LIST = `\\(\\s*(?:${SCALAR})(?:\\s*(?:,|\\sOR\\s)\\s*(?:${SCALAR}))*\\s*\\)`;
const OPERATOR = "!=|>=|<=|=|>|<";
/** One condition: `code`, `code!`, `code<op><number|"text">` or `code=(v OR v ...)` / `code=(v,v)`. */
const CONDITION = new RegExp(`^(${CODE})(?:!|\\s*(?:${OPERATOR})\\s*(?:${SCALAR}|${LIST}))?$`);
/** Separators between conditions: a comma or the word AND, outside parentheses and quotes. */
const SEPARATOR = /^(?:\s*,|\sAND\s)\s*/;

/**
 * Splits on separators outside parentheses (au=(1,2) keeps its comma). Quoted text cannot hold a
 * comma or parenthesis in this grammar, so a separator inside quotes splits the condition and
 * the pieces then fail to parse: the query is refused, never misread. Undefined when the
 * parentheses do not balance.
 */
function splitConditions(query: string): string[] | undefined {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let index = 0; index < query.length; index += 1) {
    const char = query[index];
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (depth !== 0) continue;
    const separator = SEPARATOR.exec(query.slice(index));
    if (separator === null) continue;
    parts.push(query.slice(start, index));
    index += separator[0].length - 1;
    start = index + 1;
  }
  if (depth !== 0) return undefined;
  parts.push(query.slice(start));
  return parts.map((part) => part.trim());
}

/**
 * Parses a data-attribute query against a strict grammar (the forms in the VRM spec) and returns
 * the attribute code of each condition, or undefined when the query is not in that grammar.
 * Anything this parser does not understand is refused rather than forwarded, so VRM's own parser
 * can never see a form that would hide a location condition from the check below.
 */
export function parseQuery(query: string): string[] | undefined {
  const conditions = splitConditions(query.trim());
  if (conditions === undefined || conditions.length > MAX_CONDITIONS) return undefined;
  const codes: string[] = [];
  for (const condition of conditions) {
    const match = CONDITION.exec(condition);
    if (match === null) return undefined;
    codes.push(match[1] as string);
  }
  return codes;
}

/** Location codes appearing anywhere in the text as a whole word, any case (quoted values too). */
export function locationWords(query: string): string[] {
  return [
    ...new Set(
      Array.from(query.matchAll(/[A-Za-z0-9_]+/g), (match) => match[0]).filter((word) => isLocationAttribute(word))
    )
  ];
}

const LOCATION_HINT =
  "Remove the latitude/longitude conditions. The operator can allow them with VRM_LOCATION_PRECISION=exact.";

function locationRefused(codes: readonly string[], locationPrecision: string): VrmError {
  return new VrmError("bad_request", {
    what: "The query filters on location",
    why: `${codes.join(", ")} ${codes.length === 1 ? "is a location attribute" : "are location attributes"}; VRM_LOCATION_PRECISION is ${locationPrecision}`,
    hint: LOCATION_HINT
  });
}

/**
 * Runs before the request. Refuses a query outside the grammar (always), and, unless
 * VRM_LOCATION_PRECISION=exact, any query that mentions a location code anywhere: a range
 * condition on latitude or longitude would reveal where sites are even with the values hidden.
 */
export function assertQueryAllowed(query: string, { locationPrecision }: Pick<ToolConfig, "locationPrecision">): void {
  if (parseQuery(query) === undefined) {
    throw new VrmError("bad_request", {
      what: "The query is not in the supported syntax",
      why: `expected up to ${MAX_CONDITIONS} conditions like bs>=50, bs!, au=(1,2) or x="text", joined by commas or AND`,
      hint: 'Write conditions as code, code!, code<op>number, code="text" or code=(1 OR 2); op is one of = != > >= < <=.'
    });
  }
  if (locationPrecision === "exact") return;
  const location = locationWords(query);
  if (location.length > 0) throw locationRefused(location, locationPrecision);
}

/**
 * Runs after the response, unless VRM_LOCATION_PRECISION=exact. VRM's attribute metadata can show
 * that a queried code is a position (by its format, see locationAttributeKind) even though its name is not; the
 * matching sites would then reveal position, so the whole result is refused.
 */
export function assertResultAllowed(
  query: string,
  attributes: readonly { readonly code: string; readonly formatWithUnit?: string | null | undefined }[],
  { locationPrecision }: Pick<ToolConfig, "locationPrecision">
): void {
  if (locationPrecision === "exact") return;
  const queried = new Set((parseQuery(query) ?? []).map((code) => code.toLowerCase()));
  const location = attributes
    .filter(
      (attribute) =>
        queried.has(attribute.code.toLowerCase()) && isLocationAttribute(attribute.code, attribute.formatWithUnit)
    )
    .map((attribute) => attribute.code);
  if (location.length > 0) throw locationRefused(location, locationPrecision);
}
