/**
 * Fleet-admin tools (opt-in toolset admin-readonly): who can access a site, pending invites,
 * teams and installation groups, access tokens (never their values) and the data-attribute fleet
 * search. All read-only. Names and emails of other people are masked unless VRM_EXPOSE_PII=1.
 * Keep it declarative; logic lives in src/vrm/endpoints/fleet.ts and src/dto/fleet.ts.
 *
 * Owner: B1-A (admin-readonly). The fleet tools (toolset fleet) below the admin ones are B2-G's;
 * their runs live in src/fleet (engine) and src/dto/fleet-engine.ts (results).
 */
import * as z from "zod";
import {
  AccessTokensDto,
  AttributeSearchDto,
  GroupsDto,
  InstallationUsersDto,
  InvitesDto,
  assertQueryAllowed,
  toAccessTokensDto,
  toAttributeSearchDto,
  toGroupsDto,
  toInstallationUsersDto,
  toInvitesDto
} from "../dto/fleet.js";
import { defineTool, registerVrmTool } from "../registry.js";
import {
  getGroupsOverview,
  getInstallationUsers,
  getInvites,
  listAccessTokens,
  searchByDataAttributes
} from "../vrm/endpoints/fleet.js";
import { getMe, rateHeadroom, resolveIdUser } from "../vrm/endpoints/users.js";
import { FleetAlarmSummaryDto, FleetSocDto } from "../dto/fleet-engine.js";
import { fleetAlarmSummary, fleetSocOverview } from "../fleet/run.js";
import type { FleetContext } from "../fleet/run.js";
import type { ToolContext } from "../registry.js";
import type { ErrorHint, ToolErrorCode, ToolHost } from "../registry.js";

const ID_USER = z.int().positive().optional().describe("From vrm_get_user_me; default: the token's user");

const FORBIDDEN: Partial<Record<ToolErrorCode, ErrorHint>> = {
  forbidden: {
    hint: "This VRM user lacks the admin right this needs (the public demo account has none). Check the token's rights per site.",
    nextTool: "vrm_capabilities"
  }
};

export const listInstallationUsersTool = defineTool({
  name: "vrm_list_installation_users",
  title: "List who can access a site",
  toolset: "admin-readonly",
  description:
    "List who has access to one installation: users with their access level (monitoring, full_control or technician), pending invites, pending access requests, linked teams and installation groups. Use it to audit sharing. Names and emails are masked unless VRM_EXPOSE_PII=1. Monitoring-level users only see themselves. Ids are integers; one VRM request, cached for up to 2 minutes.",
  input: z.strictObject({
    idSite: z.int().positive().describe("From vrm_list_installations")
  }),
  output: InstallationUsersDto,
  errorHints: FORBIDDEN,
  handler: async (args, ctx) =>
    toInstallationUsersDto((await getInstallationUsers(ctx.vrm, args.idSite, ctx.signal)).data, args.idSite, ctx.config)
});

export const listUserInvitesTool = defineTool({
  name: "vrm_list_user_invites",
  title: "List pending invites and requests",
  toolset: "admin-readonly",
  description:
    "List pending invites to installation groups and teams, requests to join a team or a site awaiting approval, and the count of pending site transfers, for one VRM user. Invite keys are never returned; names are masked and invite messages withheld unless VRM_EXPOSE_PII=1. Times are ISO 8601 UTC, ids integers; one VRM request, cached for up to 1 minute.",
  input: z.strictObject({ idUser: ID_USER }),
  output: InvitesDto,
  errorHints: FORBIDDEN,
  handler: async (args, ctx) => {
    const idUser = await resolveIdUser(ctx.vrm, args.idUser, ctx.signal);
    return toInvitesDto((await getInvites(ctx.vrm, idUser, ctx.signal)).data, idUser, ctx.config);
  }
});

export const listGroupsTool = defineTool({
  name: "vrm_list_groups",
  title: "List teams and installation groups",
  toolset: "admin-readonly",
  description:
    "List the teams and installation groups a VRM user belongs to, with the user's role (owner, admin), member counts and the site ids each one covers. Use it to see how a fleet is organised or which sites a team reaches. Not available when VRM_ALLOWED_SITES is set. Ids are integers; one VRM request, cached for up to 2 minutes.",
  input: z.strictObject({ idUser: ID_USER }),
  output: GroupsDto,
  errorHints: FORBIDDEN,
  handler: async (args, ctx) => {
    const idUser = await resolveIdUser(ctx.vrm, args.idUser, ctx.signal);
    return toGroupsDto((await getGroupsOverview(ctx.vrm, idUser, ctx.signal)).data, idUser);
  }
});

export const listAccessTokensTool = defineTool({
  name: "vrm_list_access_tokens",
  title: "List my VRM access tokens",
  toolset: "admin-readonly",
  description:
    "List the access tokens of the token's own VRM user: id, name, scope, creation and expiry time (ISO 8601 UTC; null expiry means it never expires) and which one this server is using. Use it for a security review of old or non-expiring tokens. Token values are never returned; VRM does not send them. Ids are integers; 2 VRM requests, cached for up to 1 minute.",
  input: z.strictObject({}),
  output: AccessTokensDto,
  errorHints: FORBIDDEN,
  handler: async (_args, ctx) => {
    const me = (await getMe(ctx.vrm, ctx.signal)).data.user;
    return toAccessTokensDto((await listAccessTokens(ctx.vrm, me.id, ctx.signal)).data, me.id, me.idAccessToken);
  }
});

export const searchByAttributeTool = defineTool({
  name: "vrm_search_installations_by_attribute",
  title: "Find sites by data attribute values",
  toolset: "admin-readonly",
  description:
    'Search the token\'s own installations by their last data-attribute values, e.g. bs<20 for battery SoC under 20 %, with the matching value per site. Query syntax (strict): up to 5 conditions joined by commas or AND, each code, code! (no data), code<op>number, code="text" or code=(1 OR 2); op is = != > >= < <=. Location codes are refused unless VRM_LOCATION_PRECISION=exact. Pages of count sites (1 to 1000, default 100); one VRM request, cached for up to 1 minute.',
  input: z.strictObject({
    query: z.string().trim().min(1).max(500).describe("Conditions on attribute codes, e.g. bs>=50,au=(1,2) (max 5)"),
    page: z.int().min(1).default(1).describe("Result page"),
    count: z.int().min(1).max(1000).default(100).describe("Sites per page")
  }),
  output: AttributeSearchDto,
  errorHints: FORBIDDEN,
  handler: async (args, ctx) => {
    assertQueryAllowed(args.query, ctx.config);
    const response = await searchByDataAttributes(ctx.vrm, args, ctx.signal);
    return toAttributeSearchDto(response.data, { query: args.query, page: args.page }, ctx.config);
  }
});

// ---------------------------------------------------------------------------------------------
// Fleet tools (toolset fleet, B2-G)
// ---------------------------------------------------------------------------------------------

const FLEET_INPUT = {
  limit: z.int().min(1).max(500).default(50).describe("Sites listed"),
  maxSeconds: z.int().min(5).max(300).default(45).describe("Time budget (s)"),
  cursor: z.string().max(200).optional().describe("coverage.nextCursor of the last call"),
  dryRun: z.boolean().default(false).describe("Estimate only: reads the site list, not each site")
};

/** Sites read at once by the per-site pass. The shared token bucket still sets the request rate. */
export const FLEET_CONCURRENCY = 4;

const FLEET_LIMITS =
  "Per-site reads run 4 at a time on the token's rate limit (burst 200, then about 3/s), report progress and stop at maxSeconds (coverage.status says why); nextCursor with the same arguments continues.";

function fleetContext(host: ToolHost, ctx: ToolContext): FleetContext {
  return {
    vrm: ctx.vrm,
    signal: ctx.signal,
    now: ctx.now,
    headroom: () => rateHeadroom(host.deps.vrm),
    progress: ctx.progress
  };
}

export function fleetAlarmSummaryTool(host: ToolHost) {
  return defineTool({
    name: "vrm_fleet_alarm_summary",
    title: "Summarise active alarms across all sites",
    toolset: "fleet",
    description: `Summarise active alarms over every site the token can read: sites with alarms, the total, and per site (most first) the count and last-seen time, from 2 VRM requests. details=true adds alarm texts of the listed sites (1 request each). ${FLEET_LIMITS}`,
    input: z.strictObject({
      details: z.boolean().default(false).describe("Read alarm texts per site"),
      ...FLEET_INPUT
    }),
    output: FleetAlarmSummaryDto,
    handler: async (args, ctx) =>
      fleetAlarmSummary(fleetContext(host, ctx), { ...args, concurrency: FLEET_CONCURRENCY })
  });
}

export function fleetSocOverviewTool(host: ToolHost) {
  return defineTool({
    name: "vrm_fleet_soc_overview",
    title: "Get battery SoC across all sites",
    toolset: "fleet",
    description: `Get the latest battery SoC (%) of every site the token can read, lowest first, with the count under lowSocPercent, minimum and mean. With admin rights one attribute search covers 1,000 sites per request; other sites get 1 request each (last 2 hours). ${FLEET_LIMITS}`,
    input: z.strictObject({
      lowSocPercent: z.number().min(0).max(100).default(20).describe("Low SoC threshold (%)"),
      ...FLEET_INPUT
    }),
    output: FleetSocDto,
    handler: async (args, ctx) => fleetSocOverview(fleetContext(host, ctx), { ...args, concurrency: FLEET_CONCURRENCY })
  });
}

export function register(host: ToolHost): void {
  registerVrmTool(host, listInstallationUsersTool);
  registerVrmTool(host, listUserInvitesTool);
  registerVrmTool(host, listGroupsTool);
  registerVrmTool(host, listAccessTokensTool);
  registerVrmTool(host, searchByAttributeTool);
  registerVrmTool(host, fleetAlarmSummaryTool(host));
  registerVrmTool(host, fleetSocOverviewTool(host));
}
