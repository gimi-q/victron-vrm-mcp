/**
 * Location domain (ADR-005, opt-in toolset `location`): GPS tracks and the site position.
 *
 * - GET /installations/{idSite}/gps-download?start&end returns a KML document
 *   (application/vnd.google-earth.kml+xml). start and end are required by the spec and live VRM
 *   answers 422 "start & end are required" without them.
 * - The site position is the lt/lg (latitude/longitude) pair in the extended installation record,
 *   GET /users/{idUser}/installations?idSite&extended=1.
 *
 * Coordinates leave this module untouched; src/dto/location.ts applies VRM_LOCATION_PRECISION.
 *
 * Runtime-agnostic: no Node imports.
 */
import * as z from "zod";
import { VrmError } from "../errors.js";
import type { VrmClient, VrmResponse } from "../http.js";

export interface GpsTrackRequest {
  readonly idSite: number;
  /** Unix seconds. */
  readonly start: number;
  /** Unix seconds. */
  readonly end: number;
}

/** JSON error bodies VRM may send with HTTP 200 instead of KML. */
const JsonFailure = z.object({ success: z.literal(false), errors: z.unknown().optional() });

function asKml(text: string, httpStatus: number): string {
  if (/<kml[\s>]/.test(text)) return text;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  const failure = JsonFailure.safeParse(parsed);
  if (failure.success) {
    const why = typeof failure.data.errors === "string" ? failure.data.errors : "success: false";
    throw new VrmError("api_error", { why, httpStatus, route: "installations.gpsDownload" });
  }
  throw new VrmError("invalid_response", {
    why: "expected a KML document from gps-download",
    httpStatus,
    route: "installations.gpsDownload"
  });
}

/** GET /installations/{idSite}/gps-download. Live demo body: test/fixtures/location/gps-empty.json. */
export async function getGpsTrack(
  vrm: VrmClient,
  request: GpsTrackRequest,
  signal?: AbortSignal
): Promise<VrmResponse<string>> {
  // responseType "text" makes the core hand back the body as a string.
  const response = await vrm.request<string>({
    route: "installations.gpsDownload",
    params: { idSite: request.idSite },
    query: { start: request.start, end: request.end },
    responseType: "text",
    signal
  });
  return { ...response, data: asKml(response.data, response.status) };
}

const ExtendedAttribute = z.object({
  code: z.string().nullish(),
  rawValue: z.union([z.number(), z.string()]).nullish(),
  timestamp: z.number().nullish()
});

/** GET /users/{idUser}/installations?idSite&extended=1, reduced to what location needs. */
export const SiteLocationResponse = z.object({
  success: z.literal(true),
  records: z.array(
    z.object({
      idSite: z.int(),
      name: z.string().nullish(),
      timezone: z.string().nullish(),
      extended: z.array(ExtendedAttribute).nullish()
    })
  )
});
export type SiteLocationResponse = z.infer<typeof SiteLocationResponse>;

export function getSiteLocation(
  vrm: VrmClient,
  request: { readonly idUser: number; readonly idSite: number },
  signal?: AbortSignal
): Promise<VrmResponse<SiteLocationResponse>> {
  return vrm.getJson(
    {
      route: "users.installations",
      params: { idUser: request.idUser },
      query: { idSite: request.idSite, extended: 1 },
      signal
    },
    SiteLocationResponse
  );
}
