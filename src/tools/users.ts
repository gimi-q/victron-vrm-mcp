/**
 * Users domain tools: the account, its installations, search (also by portal id) and the
 * capabilities summary. This file is the exemplar for every domain (docs/CONTRIBUTING-TOOLS.md).
 * Keep it declarative; logic lives in src/vrm/endpoints/users.ts (VRM calls) and src/dto/users.ts
 * (mapping), which are unit- and mutation-tested.
 *
 * Owner: B1-A.
 */
import * as z from "zod";
import {
  CapabilitiesDto,
  InstallationListDto,
  SearchResultDto,
  UserMeDto,
  enabledToolsets,
  toCapabilitiesDto,
  toInstallationListDto,
  toSearchResultDto,
  toUserMeDto
} from "../dto/users.js";
import { defineTool, registerVrmTool } from "../registry.js";
import {
  getMe,
  getSiteId,
  listInstallations,
  rateHeadroom,
  resolveIdUser,
  searchInstallations
} from "../vrm/endpoints/users.js";
import type { ToolHost } from "../registry.js";

const ID_USER = z.int().positive().optional().describe("From vrm_get_user_me; default: the token's user");

export const getUserMe = defineTool({
  name: "vrm_get_user_me",
  title: "Get my VRM account",
  toolset: "core",
  description:
    "Get the VRM account that owns the configured access token: user id (idUser), name, country, access level and the id of the token in use. Use idUser with vrm_list_installations. The email is masked unless VRM_EXPOSE_PII=1. Ids are integers; one VRM request, cached for up to 5 minutes.",
  input: z.strictObject({}),
  output: UserMeDto,
  handler: async (_args, ctx) => toUserMeDto((await getMe(ctx.vrm, ctx.signal)).data, ctx.config)
});

export const listInstallationsTool = defineTool({
  name: "vrm_list_installations",
  title: "List my installations",
  toolset: "core",
  description:
    "List the VRM installations (sites) this token can read: idSite, name, portal id, time zone, ownership and access level (0 monitoring, 1 full control, 2 technician). Start here to find the idSite other tools need. extended=true adds last-seen time, active alarm count and tag names (larger output). Ids are integers; 1 or 2 VRM requests, cached for up to 2 minutes.",
  input: z.strictObject({
    idUser: ID_USER,
    idSite: z.int().positive().optional().describe("Return only this idSite"),
    extended: z.boolean().default(false).describe("Add last seen, active alarms and tags")
  }),
  output: InstallationListDto,
  handler: async (args, ctx) => {
    const idUser = await resolveIdUser(ctx.vrm, args.idUser, ctx.signal);
    const response = await listInstallations(
      ctx.vrm,
      { idUser, idSite: args.idSite, extended: args.extended },
      ctx.signal
    );
    return toInstallationListDto(response.data.records, { idUser, extended: args.extended });
  }
});

export const searchInstallationsTool = defineTool({
  name: "vrm_search_user_installations",
  title: "Search installations",
  toolset: "core",
  description:
    "Search the installations this token can read by site name, site id, portal id, device serial number, or a user's name or email. Use it instead of vrm_list_installations when the account has many sites. Returns idSite, portal id and name per match and the number of matches returned; ids are integers. query is 1 to 200 characters; one VRM request, cached for up to 1 minute.",
  input: z.strictObject({
    idUser: ID_USER,
    query: z.string().trim().min(1).max(200).describe("Text to search for")
  }),
  output: SearchResultDto,
  handler: async (args, ctx) => {
    const idUser = await resolveIdUser(ctx.vrm, args.idUser, ctx.signal);
    const response = await searchInstallations(ctx.vrm, { idUser, query: args.query }, ctx.signal);
    return toSearchResultDto(response.data, args.query);
  }
});

export const findSiteIdTool = defineTool({
  name: "vrm_find_site_id",
  title: "Find a site id from its portal id",
  toolset: "core",
  description:
    "Find the integer idSite of an installation from its VRM portal id (installation identifier, e.g. c0619ab1a2b3). Admins can look up any site. Not available with VRM_ALLOWED_SITES. One VRM request.",
  input: z.strictObject({
    identifier: z
      .string()
      .trim()
      .regex(/^[\w-]{1,64}$/)
      .describe("Portal id")
  }),
  output: z.object({ identifier: z.string(), idSite: z.int() }),
  handler: async (args, ctx) => {
    const idUser = await resolveIdUser(ctx.vrm, undefined, ctx.signal);
    const response = await getSiteId(ctx.vrm, { idUser, identifier: args.identifier }, ctx.signal);
    return { identifier: args.identifier, idSite: response.data.records.site_id };
  }
});

/** Built per host: it reports that host's enabled tools and rate limiter. */
export function capabilitiesTool(host: ToolHost) {
  return defineTool({
    name: "vrm_capabilities",
    title: "Check what this server and token can do",
    toolset: "core",
    description:
      "Check what this server can do for the configured token: the account, the enabled toolsets and tool count, the rate-limit headroom (requests that can be sent now; VRM allows a burst of 200, then about 3 per second) and, per site, the access level and the VRM view permissions granted. Use it after a forbidden error or before planning many calls. maxSites limits the site list (1 to 500, default 50); 2 VRM requests.",
    input: z.strictObject({
      maxSites: z.int().min(1).max(500).default(50).describe("Most sites to list")
    }),
    output: CapabilitiesDto,
    handler: async (args, ctx) => {
      const me = (await getMe(ctx.vrm, ctx.signal)).data;
      const sites = await listInstallations(ctx.vrm, { idUser: me.user.id, extended: true }, ctx.signal);
      return toCapabilitiesDto({
        me,
        installations: sites.data.records,
        ...enabledToolsets(host.queued, host.enabled),
        headroom: await rateHeadroom(host.deps.vrm),
        maxSites: args.maxSites
      });
    }
  });
}

export function register(host: ToolHost): void {
  registerVrmTool(host, getUserMe);
  registerVrmTool(host, listInstallationsTool);
  registerVrmTool(host, searchInstallationsTool);
  registerVrmTool(host, findSiteIdTool);
  registerVrmTool(host, capabilitiesTool(host));
}
