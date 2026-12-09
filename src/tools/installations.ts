/**
 * Installations domain tools (one site): device overview and tags. Keep it declarative; logic
 * lives in src/vrm/endpoints/installations.ts and src/dto/installations.ts. Owner: B1-A.
 *
 * vrm_download_gps_data belongs to B1-D's location toolset and is not part of this domain.
 */
import * as z from "zod";
import { SystemOverviewDto, TagSourceSchema, TagsDto, toSystemOverviewDto, toTagsDto } from "../dto/installations.js";
import { defineTool, registerVrmTool } from "../registry.js";
import { getSystemOverview, getTags } from "../vrm/endpoints/installations.js";
import type { ToolHost } from "../registry.js";

const SITE_ID = z.int().positive().describe("From vrm_list_installations");

export const getSystemOverviewTool = defineTool({
  name: "vrm_get_system_overview",
  title: "Get site device overview",
  toolset: "core",
  description:
    "Get the devices connected to one installation: role, custom name, product, firmware version, device instance and when each last sent data (ISO 8601 UTC). Use it to see what hardware a site has before asking for device data. Network details of the GX (IP addresses, remote support ports) are never returned. Ids and instances are integers; one VRM request, cached for up to 30 seconds.",
  input: z.strictObject({ idSite: SITE_ID }),
  output: SystemOverviewDto,
  handler: async (args, ctx) =>
    toSystemOverviewDto((await getSystemOverview(ctx.vrm, args.idSite, ctx.signal)).data, args.idSite)
});

export const getInstallationTagsTool = defineTool({
  name: "vrm_get_installation_tags",
  title: "Get site tags",
  toolset: "core",
  description:
    "Get the tags of one installation with their source (user, team, group or predefined such as No alarm), for grouping or filtering sites. Optionally filter by source. idSite is an integer id; one VRM request, cached for up to 5 minutes.",
  input: z.strictObject({
    idSite: SITE_ID,
    source: TagSourceSchema.optional().describe("Only tags from this source")
  }),
  output: TagsDto,
  handler: async (args, ctx) =>
    toTagsDto((await getTags(ctx.vrm, { idSite: args.idSite, source: args.source }, ctx.signal)).data, args.idSite)
});

export function register(host: ToolHost): void {
  registerVrmTool(host, getSystemOverviewTool);
  registerVrmTool(host, getInstallationTagsTool);
}
