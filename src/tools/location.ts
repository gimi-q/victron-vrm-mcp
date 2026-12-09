/**
 * Location tools (ADR-005): opt-in toolset `location`, coordinates reduced to
 * VRM_LOCATION_PRECISION (none by default) in src/dto/location.ts. They replace the pre-1.0
 * vrm_download_gps_data, which returned raw KML.
 *
 * Owner: B1-D.
 */
import * as z from "zod";
import {
  checkTrackRange,
  DEFAULT_TRACK_POINTS,
  GpsTrackDto,
  MAX_TRACK_POINTS,
  SiteLocationDto,
  toGpsTrackDto,
  toSiteLocationDto
} from "../dto/location.js";
import { defineTool, registerVrmTool } from "../registry.js";
import { toEpochSeconds } from "../time.js";
import { getGpsTrack, getSiteLocation } from "../vrm/endpoints/location.js";
import type { ToolHost } from "../registry.js";

const SITE = z.int().positive().describe("From vrm_list_installations");

export const getGpsTrackTool = defineTool({
  name: "vrm_get_gps_track",
  title: "Get a GPS track",
  toolset: "location",
  description:
    "Get the GPS track of a mobile installation (boat, vehicle) between two times, as points with latitude and longitude in degrees, altitude in metres and times (UTC). Use it to answer where a site went. Coordinates follow VRM_LOCATION_PRECISION: none (default) returns only the point count and times, city rounds to about 1 km, exact returns VRM's values. start and end are Unix seconds and both required; max 5000 points (default 500), evenly downsampled. One VRM request.",
  input: z.strictObject({
    idSite: SITE,
    start: z.int().positive().describe("Unix seconds (ms accepted)"),
    end: z.int().positive().describe("Unix seconds (ms accepted)"),
    maxPoints: z.int().min(2).max(MAX_TRACK_POINTS).optional().describe("Max points after even downsampling")
  }),
  output: GpsTrackDto,
  errorHints: { output_too_large: { hint: "Ask for a shorter range or a lower maxPoints." } },
  handler: async (args, ctx) => {
    const start = toEpochSeconds(args.start);
    const end = toEpochSeconds(args.end);
    checkTrackRange(start, end);
    const response = await getGpsTrack(ctx.vrm, { idSite: args.idSite, start, end }, ctx.signal);
    return toGpsTrackDto(response.data, {
      idSite: args.idSite,
      startS: start,
      endS: end,
      precision: ctx.config.locationPrecision,
      maxPoints: args.maxPoints ?? DEFAULT_TRACK_POINTS
    });
  }
});

export const getSiteLocationTool = defineTool({
  name: "vrm_get_site_location",
  title: "Get a site's position",
  toolset: "location",
  description:
    "Get the last GPS position VRM has for one installation, as latitude and longitude in degrees (WGS84). Use it for where a site or boat is now. Coordinates follow VRM_LOCATION_PRECISION: none (default) returns no coordinates, city rounds to about 1 km, exact returns VRM's values. Needs idUser and idSite (integers); one VRM request, cached for up to 2 minutes.",
  input: z.strictObject({
    idUser: z.int().positive().describe("idUser from vrm_get_user_me"),
    idSite: SITE
  }),
  output: SiteLocationDto,
  handler: async (args, ctx) => {
    const response = await getSiteLocation(ctx.vrm, args, ctx.signal);
    return toSiteLocationDto(response.data, { idSite: args.idSite, precision: ctx.config.locationPrecision });
  }
});

export function register(host: ToolHost): void {
  registerVrmTool(host, getGpsTrackTool);
  registerVrmTool(host, getSiteLocationTool);
}
