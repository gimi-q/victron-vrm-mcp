/**
 * Location DTOs (ADR-005). Every coordinate this server returns goes through applyPrecision:
 *
 * - none (default): no coordinates at all; only counts and times.
 * - city: latitude and longitude rounded to CITY_DECIMALS (2) decimal places. 0.01 degree is
 *   about 1.1 km of latitude and at most 1.1 km of longitude, so a point is placed to within
 *   roughly 1 km. Altitude is dropped and consecutive track points that round to the same place
 *   are merged.
 * - exact: coordinates as VRM sends them.
 *
 * KML is parsed with plain string scanning (no DOM, so it runs on Workers too). Two encodings are
 * read: <coordinates> tuples "lon,lat[,alt]" (LineString, Point) and gx:Track <when>/<gx:coord>
 * pairs. Anything else in the document is ignored.
 *
 * Runtime-agnostic: no Node imports.
 */
import * as z from "zod";
import { isPlausibleEpochMs, formatLocalIso, zoneOrUtc } from "../time.js";
import { finiteOrNull, round } from "../units.js";
import { VrmError } from "../vrm/errors.js";
import { downsample } from "./series.js";
import type { SiteLocationResponse } from "../vrm/endpoints/location.js";

/** Same values as VRM_LOCATION_PRECISION in src/config.ts. */
export type LocationPrecision = "none" | "city" | "exact";

export const CITY_DECIMALS = 2;
export const DEFAULT_TRACK_POINTS = 500;
export const MAX_TRACK_POINTS = 5000;

const PRECISION_NOTE: Readonly<Record<LocationPrecision, string | null>> = {
  none: "Coordinates hidden: VRM_LOCATION_PRECISION is none (the default). The operator can set city (about 1 km) or exact.",
  city: "Coordinates rounded to 2 decimal places (about 1 km) because VRM_LOCATION_PRECISION is city.",
  exact: null
};

// ---------------------------------------------------------------------------------------------
// Location attribute classifier: the single place that decides whether a VRM data attribute
// reveals where a site is. Every DTO that passes VRM attributes through (widgets, installation
// extended attributes) must ask it and apply VRM_LOCATION_PRECISION. It fails closed: anything
// that looks like a position, altitude, course or GPS reading counts.
// ---------------------------------------------------------------------------------------------

/** latitude and longitude can be rounded at city precision; "other" (altitude, speed, course) is dropped. */
export type LocationKind = "latitude" | "longitude" | "other";

/**
 * Attribute codes, lower-cased. lt and lg are the GPS position codes VRM uses (live demo,
 * 2026-12-07). The rest cover GPS speed, altitude and course under the names VRM and Venus OS
 * use for them; the demo has no GPS device, so those are matched by name and description too.
 * "alt" is deliberately absent: matched case-insensitively it would catch ALT, the battery
 * low-temperature alarm (live BatterySummary). Altitude is caught by its description.
 */
const LOCATION_CODES: Readonly<Record<string, LocationKind>> = {
  lt: "latitude",
  lat: "latitude",
  latitude: "latitude",
  lg: "longitude",
  lng: "longitude",
  lon: "longitude",
  longitude: "longitude",
  altitude: "other",
  speed: "other",
  gpsspeed: "other",
  course: "other",
  heading: "other"
};

/**
 * What kind of location an attribute reveals, or null when it reveals none. `format` may be a
 * VRM format string ("%.5F LAT") or a bare unit ("LAT"); `description` is VRM's label. Matching
 * is case-insensitive.
 */
export function locationAttributeKind(
  code: string | null | undefined,
  format?: string | null,
  description?: string | null
): LocationKind | null {
  const key = (code ?? "").toLowerCase();
  if (Object.hasOwn(LOCATION_CODES, key)) return LOCATION_CODES[key] as LocationKind;
  const unit = format ?? "";
  const label = description ?? "";
  if (/\bLAT\b/i.test(unit) || /latitude/i.test(label)) return "latitude";
  if (/\b(LNG|LON)\b/i.test(unit) || /longitude/i.test(label)) return "longitude";
  if (/\b(altitude|course|heading|gps)\b/i.test(label)) return "other";
  return null;
}

/** True when an attribute reveals location (see locationAttributeKind). */
export function isLocationAttribute(
  code: string | null | undefined,
  format?: string | null,
  description?: string | null
): boolean {
  return locationAttributeKind(code, format, description) !== null;
}

/** What a DTO does with one attribute value: pass it through, round it to city precision, or drop it. */
export type LocationAction = "show" | "round" | "drop";

/**
 * The precision policy for one attribute, given what locationAttributeKind says it is. Below
 * exact, latitude and longitude are rounded at city and dropped at none; altitude, speed and
 * course ("other") are always dropped, because rounding does not make them coarse.
 */
export function locationAction(kind: LocationKind | null, precision: LocationPrecision): LocationAction {
  if (kind === null || precision === "exact") return "show";
  return precision === "city" && kind !== "other" ? "round" : "drop";
}

/** A coordinate value rounded to CITY_DECIMALS; null stays null. */
export const cityRound = (value: number | null): number | null => round(value, CITY_DECIMALS);

/**
 * Refuses location attribute codes in a request unless VRM_LOCATION_PRECISION is exact: the
 * values VRM would return are positions, and a request for them cannot be answered at a coarser
 * precision without first fetching them. Throws VrmError(bad_request).
 */
export function assertNoLocationCodes(
  tool: string,
  codes: readonly string[] | undefined,
  precision: LocationPrecision
): void {
  if (precision === "exact") return;
  const located = (codes ?? []).filter((code) => isLocationAttribute(code));
  if (located.length === 0) return;
  throw new VrmError("bad_request", {
    what: `Invalid ${tool} arguments`,
    why: `attributeCodes ${located.join(", ")} are location data; VRM_LOCATION_PRECISION is ${precision}`,
    hint: "Use vrm_get_site_location for the site's position. The operator can allow location codes with VRM_LOCATION_PRECISION=exact."
  });
}

export interface Coordinates {
  readonly latitude: number;
  readonly longitude: number;
}

/** A coordinate pair reduced to the configured precision; null when precision is none or the pair is invalid. */
export function applyPrecision(
  latitude: number | null,
  longitude: number | null,
  precision: LocationPrecision
): Coordinates | null {
  if (precision === "none" || latitude === null || longitude === null) return null;
  if (!isCoordinate(latitude, longitude)) return null;
  if (precision === "exact") return { latitude, longitude };
  return {
    latitude: round(latitude, CITY_DECIMALS) as number,
    longitude: round(longitude, CITY_DECIMALS) as number
  };
}

export function isCoordinate(latitude: number, longitude: number): boolean {
  return Math.abs(latitude) <= 90 && Math.abs(longitude) <= 180;
}

export interface TrackPoint {
  readonly latitude: number;
  readonly longitude: number;
  readonly altitudeM: number | null;
  readonly tsMs: number | null;
}

function point(lon: string | undefined, lat: string | undefined, alt: string | undefined, tsMs: number | null) {
  const longitude = finiteOrNull(lon);
  const latitude = finiteOrNull(lat);
  if (latitude === null || longitude === null || !isCoordinate(latitude, longitude)) return null;
  return { latitude, longitude, altitudeM: finiteOrNull(alt), tsMs };
}

const inner = (xml: string, tag: string): string[] =>
  Array.from(xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, "g")), (m) => m[1] as string);

/** Whitespace-separated tokens of a KML text node. */
const tokens = (text: string): string[] => text.match(/\S+/g) ?? [];

function whenMs(text: string): number | null {
  const ms = Date.parse(text.trim());
  return isPlausibleEpochMs(ms) ? ms : null;
}

/** Track points from a KML document, in document order. Invalid tuples are skipped. */
export function parseKml(kml: string): TrackPoint[] {
  const points: (TrackPoint | null)[] = [];
  for (const track of inner(kml, "gx:Track")) {
    const whens = inner(track, "when");
    inner(track, "gx:coord").forEach((coord, index) => {
      const [lon, lat, alt] = tokens(coord);
      const when = whens[index];
      points.push(point(lon, lat, alt, when === undefined ? null : whenMs(when)));
    });
  }
  for (const block of inner(kml, "coordinates")) {
    for (const tuple of tokens(block)) {
      const [lon, lat, alt] = tuple.split(",");
      points.push(point(lon, lat, alt, null));
    }
  }
  return points.filter((one): one is TrackPoint => one !== null);
}

const LatLon = {
  latitude: z.number().min(-90).max(90),
  longitude: z.number().min(-180).max(180)
};

export const GpsTrackDto = z.object({
  idSite: z.int().positive(),
  timeZone: z.string(),
  start: z.string(),
  end: z.string(),
  precision: z.enum(["none", "city", "exact"]),
  pointsTotal: z.int().min(0).describe("Before downsampling"),
  downsampled: z.boolean(),
  firstTs: z.string().nullable(),
  lastTs: z.string().nullable(),
  points: z
    .array(
      z.object({
        ...LatLon,
        altitudeM: z.number().nullable().describe("exact precision only"),
        ts: z.string().nullable().describe("null if the KML has no time")
      })
    )
    .describe("Time order"),
  note: z.string().nullable().describe("Why points are hidden, rounded or missing")
});
export type GpsTrackDto = z.infer<typeof GpsTrackDto>;

export interface GpsTrackOptions {
  readonly idSite: number;
  readonly startS: number;
  readonly endS: number;
  readonly precision: LocationPrecision;
  readonly maxPoints: number;
}

/** Both bounds are required by VRM; an empty or reversed range is a caller error. */
export function checkTrackRange(startS: number, endS: number): void {
  if (startS >= endS) {
    throw new VrmError("bad_request", { what: "Invalid vrm_get_gps_track arguments", why: "start must be before end" });
  }
}

/** GPS times are UTC: gps-download does not name the site's zone. */
const iso = (ms: number | null) => (ms === null ? null : formatLocalIso(ms, "UTC"));

/** Merges consecutive points that land on the same coordinates (keeps the first of each run). */
function dedupeConsecutive<T extends Coordinates>(items: readonly T[]): T[] {
  return items.filter(
    (item, index) =>
      index === 0 ||
      item.latitude !== (items[index - 1] as T).latitude ||
      item.longitude !== (items[index - 1] as T).longitude
  );
}

export function toGpsTrackDto(kml: string, options: GpsTrackOptions): GpsTrackDto {
  const parsed = parseKml(kml);
  const times = parsed.flatMap((one) => (one.tsMs === null ? [] : [one.tsMs]));
  const reduced = parsed.flatMap((one) => {
    const coordinates = applyPrecision(one.latitude, one.longitude, options.precision);
    if (coordinates === null) return [];
    const altitudeM = options.precision === "exact" ? one.altitudeM : null;
    return [{ ...coordinates, altitudeM, ts: iso(one.tsMs) }];
  });
  const kept = options.precision === "city" ? dedupeConsecutive(reduced) : reduced;
  const points = downsample(kept, options.maxPoints);
  const notes = [PRECISION_NOTE[options.precision]];
  if (parsed.length === 0) notes.push("VRM has no GPS track for this site in the requested range.");
  return {
    idSite: options.idSite,
    timeZone: "UTC",
    start: formatLocalIso(options.startS * 1000, "UTC"),
    end: formatLocalIso(options.endS * 1000, "UTC"),
    precision: options.precision,
    pointsTotal: parsed.length,
    downsampled: points.length < kept.length,
    firstTs: iso(times.length === 0 ? null : Math.min(...times)),
    lastTs: iso(times.length === 0 ? null : Math.max(...times)),
    points,
    note: notes.filter((one) => one !== null).join(" ") || null
  };
}

export const SiteLocationDto = z.object({
  idSite: z.int().positive(),
  timeZone: z.string(),
  name: z.string().nullable(),
  precision: z.enum(["none", "city", "exact"]),
  latitude: LatLon.latitude.nullable(),
  longitude: LatLon.longitude.nullable(),
  ts: z.string().nullable().describe("Time of the GPS fix"),
  note: z.string().nullable().describe("Why coordinates are hidden, rounded or missing")
});
export type SiteLocationDto = z.infer<typeof SiteLocationDto>;

const LATITUDE = "lt";
const LONGITUDE = "lg";

export function toSiteLocationDto(
  raw: SiteLocationResponse,
  options: { readonly idSite: number; readonly precision: LocationPrecision }
): SiteLocationDto {
  const site = raw.records.find((record) => record.idSite === options.idSite);
  if (site === undefined) {
    throw new VrmError("not_found", {
      what: "This user has no such installation",
      why: `idSite ${options.idSite} is not in the user's installation list`
    });
  }
  const attribute = (code: string) => site.extended?.find((one) => one.code === code);
  const lat = attribute(LATITUDE);
  const lon = attribute(LONGITUDE);
  const coordinates = applyPrecision(finiteOrNull(lat?.rawValue), finiteOrNull(lon?.rawValue), options.precision);
  const fixMs = (lat?.timestamp ?? lon?.timestamp ?? Number.NaN) * 1000;
  const known = lat !== undefined && lon !== undefined;
  const zone = zoneOrUtc(site.timezone);
  const note = known ? PRECISION_NOTE[options.precision] : "VRM reports no GPS position for this installation.";
  return {
    idSite: site.idSite,
    timeZone: zone,
    name: site.name ?? null,
    precision: options.precision,
    latitude: coordinates?.latitude ?? null,
    longitude: coordinates?.longitude ?? null,
    ts: coordinates !== null && isPlausibleEpochMs(fixMs) ? formatLocalIso(fixMs, zone) : null,
    note
  };
}
