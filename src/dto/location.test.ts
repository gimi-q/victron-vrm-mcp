import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { formatLocalIso } from "../time.js";
import { loadFixture } from "../../test/support/fixtures.js";
import { SiteLocationResponse } from "../vrm/endpoints/location.js";
import {
  applyPrecision,
  assertNoLocationCodes,
  checkTrackRange,
  cityRound,
  GpsTrackDto,
  isCoordinate,
  isLocationAttribute,
  locationAction,
  locationAttributeKind,
  parseKml,
  SiteLocationDto,
  toGpsTrackDto,
  toSiteLocationDto
} from "./location.js";
import type { LocationPrecision } from "./location.js";
import type { VrmError } from "../vrm/errors.js";

/**
 * KML documents written by hand from the OGC KML 2.2 standard and Google's gx:Track extension.
 * The demo installation has no GPS track (see test/fixtures/location/gps-empty.json), so there is
 * no live track to capture.
 */
const lineString = (coordinates: string) =>
  `<?xml version="1.0" encoding="UTF-8"?><kml xmlns="http://www.opengis.net/kml/2.2"><Document><Placemark><LineString><coordinates>${coordinates}</coordinates></LineString></Placemark></Document></kml>`;
const gxTrack = (rows: readonly [string, string][]) =>
  `<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2"><Document><Placemark><gx:Track>${rows
    .map(([when]) => `<when>${when}</when>`)
    .join(
      ""
    )}${rows.map(([, coord]) => `<gx:coord>${coord}</gx:coord>`).join("")}</gx:Track></Placemark></Document></kml>`;

const EMPTY_KML = loadFixture("location", "gps-empty").body as string;
const TRACK = gxTrack([
  ["2026-12-01T10:00:00+00:00", "-2.109381 44.715512 3"],
  ["2026-12-01T10:05:00+00:00", "-2.104 44.7171 4"],
  ["2026-12-01T10:10:00+00:00", "-2.0951 44.72 5"]
]);
const START = 1796000000;
const END = 1796600000;
const track = (kml: string, precision: LocationPrecision, maxPoints = 500) =>
  toGpsTrackDto(kml, { idSite: 7, startS: START, endS: END, precision, maxPoints });

describe("applyPrecision", () => {
  it("returns nothing at precision none", () => {
    expect(applyPrecision(44.715512, -2.109381, "none")).toBeNull();
  });

  it("rounds to 2 decimals (about 1 km) at city and never returns -0", () => {
    expect(applyPrecision(44.715512, -2.109381, "city")).toEqual({ latitude: 44.72, longitude: -2.11 });
    expect(Object.is(applyPrecision(-0.001, -0.004, "city")?.longitude, 0)).toBe(true);
  });

  it("passes coordinates through at exact", () => {
    expect(applyPrecision(44.715512, -2.109381, "exact")).toEqual({ latitude: 44.715512, longitude: -2.109381 });
  });

  it("returns null for a missing or out-of-range pair", () => {
    expect(applyPrecision(null, 1, "exact")).toBeNull();
    expect(applyPrecision(1, null, "exact")).toBeNull();
    expect(applyPrecision(91, 1, "exact")).toBeNull();
    expect(applyPrecision(1, -181, "city")).toBeNull();
  });
});

describe("isCoordinate", () => {
  it("accepts the closed WGS84 ranges", () => {
    expect([
      isCoordinate(90, 180),
      isCoordinate(-90, -180),
      isCoordinate(90.0001, 0),
      isCoordinate(0, 180.0001)
    ]).toEqual([true, true, false, false]);
  });
});

describe("parseKml", () => {
  it("reads gx:Track when/coord pairs", () => {
    expect(parseKml(TRACK)).toEqual([
      { latitude: 44.715512, longitude: -2.109381, altitudeM: 3, tsMs: Date.UTC(2026, 11, 1, 10, 0, 0) },
      { latitude: 44.7171, longitude: -2.104, altitudeM: 4, tsMs: Date.UTC(2026, 11, 1, 10, 5, 0) },
      { latitude: 44.72, longitude: -2.0951, altitudeM: 5, tsMs: Date.UTC(2026, 11, 1, 10, 10, 0) }
    ]);
  });

  it("reads LineString coordinates with and without altitude, across whitespace", () => {
    expect(parseKml(lineString("\n  -2.1,44.7,10\n\t-2.2,44.8  "))).toEqual([
      { latitude: 44.7, longitude: -2.1, altitudeM: 10, tsMs: null },
      { latitude: 44.8, longitude: -2.2, altitudeM: null, tsMs: null }
    ]);
  });

  it("skips invalid tuples, bad times and coords without a matching when", () => {
    const kml = `<kml><gx:Track><when>not a date</when><gx:coord>1 2 3</gx:coord><gx:coord>4 5</gx:coord><gx:coord>x 5</gx:coord></gx:Track><coordinates kind="x">1,2 200,1 1,95 a,b ,</coordinates></kml>`;
    expect(parseKml(kml)).toEqual([
      { latitude: 2, longitude: 1, altitudeM: 3, tsMs: null },
      { latitude: 5, longitude: 4, altitudeM: null, tsMs: null },
      { latitude: 2, longitude: 1, altitudeM: null, tsMs: null }
    ]);
  });

  it("rejects a tuple with a missing latitude", () => {
    expect(
      parseKml("<kml><coordinates>1,abc 1</coordinates><gx:Track><gx:coord>4</gx:coord></gx:Track></kml>")
    ).toEqual([]);
  });

  it("tolerates padding and repeated spaces inside gx:coord and when", () => {
    const kml =
      "<kml><gx:Track><when>\n 2026-12-01T10:00:00Z \n</when><gx:coord>\n  -2.1   44.7  3 \n</gx:coord></gx:Track></kml>";
    expect(parseKml(kml)).toEqual([
      { latitude: 44.7, longitude: -2.1, altitudeM: 3, tsMs: Date.UTC(2026, 11, 1, 10, 0, 0) }
    ]);
  });

  it("reads an empty coordinates element as no points", () => {
    expect(parseKml("<kml><coordinates></coordinates><coordinates> </coordinates></kml>")).toEqual([]);
  });

  it("finds nothing in the live empty demo document", () => {
    expect(parseKml(EMPTY_KML)).toEqual([]);
  });
});

describe("toGpsTrackDto", () => {
  it("hides every coordinate at precision none but keeps counts and times", () => {
    const dto = track(TRACK, "none");
    expect(GpsTrackDto.parse(dto)).toEqual(dto);
    expect(dto).toEqual({
      idSite: 7,
      timeZone: "UTC",
      start: formatLocalIso(START * 1000, "UTC"),
      end: formatLocalIso(END * 1000, "UTC"),
      precision: "none",
      pointsTotal: 3,
      downsampled: false,
      firstTs: "2026-12-01T10:00:00+00:00",
      lastTs: "2026-12-01T10:10:00+00:00",
      points: [],
      note: "Coordinates hidden: VRM_LOCATION_PRECISION is none (the default). The operator can set city (about 1 km) or exact."
    });
  });

  it("rounds to about 1 km at city, drops altitude and merges points that land together", () => {
    const dto = track(TRACK, "city");
    expect(dto.points).toEqual([
      { latitude: 44.72, longitude: -2.11, altitudeM: null, ts: "2026-12-01T10:00:00+00:00" },
      { latitude: 44.72, longitude: -2.1, altitudeM: null, ts: "2026-12-01T10:05:00+00:00" }
    ]);
    expect(dto.note).toMatch(/^Coordinates rounded to 2 decimal places/);
    expect(dto.pointsTotal).toBe(3);
  });

  it("keeps points that differ only in latitude at city", () => {
    const dto = track(lineString("-2.11,44.70 -2.11,44.72"), "city");
    expect(dto.points.map((one) => one.latitude)).toEqual([44.7, 44.72]);
  });

  it("never merges repeated points at exact", () => {
    const point = { latitude: 2, longitude: 1, altitudeM: null, ts: null };
    expect(track(lineString("1,2 1,2"), "exact").points).toEqual([point, point]);
  });

  it("ignores untimed points when finding the first and last time", () => {
    const mixed = gxTrack([["2026-12-01T10:05:00+00:00", "1 2"]]).replace(
      "</Document>",
      "<Placemark><Point><coordinates>3,4</coordinates></Point></Placemark></Document>"
    );
    expect(track(mixed, "none")).toMatchObject({
      pointsTotal: 2,
      firstTs: "2026-12-01T10:05:00+00:00",
      lastTs: "2026-12-01T10:05:00+00:00"
    });
  });

  it("returns VRM's points at exact, downsampled to maxPoints", () => {
    const exact = track(TRACK, "exact");
    expect(exact.points[0]).toEqual({
      latitude: 44.715512,
      longitude: -2.109381,
      altitudeM: 3,
      ts: "2026-12-01T10:00:00+00:00"
    });
    expect(exact.note).toBeNull();
    const small = track(TRACK, "exact", 2);
    expect(small.points.map((one) => one.ts)).toEqual(["2026-12-01T10:00:00+00:00", "2026-12-01T10:10:00+00:00"]);
    expect([small.downsampled, exact.downsampled]).toEqual([true, false]);
  });

  it("reports an empty track (live demo body) with null times", () => {
    const dto = track(EMPTY_KML, "exact");
    expect(dto).toMatchObject({ pointsTotal: 0, firstTs: null, lastTs: null, points: [] });
    expect(dto.note).toBe("VRM has no GPS track for this site in the requested range.");
    expect(track(EMPTY_KML, "none").note).toBe(
      "Coordinates hidden: VRM_LOCATION_PRECISION is none (the default). The operator can set city (about 1 km) or exact. VRM has no GPS track for this site in the requested range."
    );
  });

  it("takes first and last times by value, not by document order", () => {
    const shuffled = gxTrack([
      ["2026-12-01T10:05:00+00:00", "1 1"],
      ["2026-12-01T10:00:00+00:00", "1 2"],
      ["2026-12-01T10:10:00+00:00", "1 3"]
    ]);
    expect(track(shuffled, "none")).toMatchObject({
      firstTs: "2026-12-01T10:00:00+00:00",
      lastTs: "2026-12-01T10:10:00+00:00"
    });
  });

  it("property: precision none never emits a coordinate, whatever the track", () => {
    const coordinate = fc.tuple(
      fc.double({ min: -180, max: 180, noNaN: true }),
      fc.double({ min: -90, max: 90, noNaN: true }),
      fc.option(fc.double({ min: -500, max: 9000, noNaN: true }))
    );
    fc.assert(
      fc.property(fc.array(coordinate, { maxLength: 40 }), fc.boolean(), (points, asTrack) => {
        const text = asTrack
          ? gxTrack(
              points.map(([lon, lat, alt], index) => [
                new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString(),
                `${lon} ${lat}${alt === null ? "" : ` ${alt}`}`
              ])
            )
          : lineString(points.map(([lon, lat, alt]) => `${lon},${lat}${alt === null ? "" : `,${alt}`}`).join(" "));
        const dto = track(text, "none");
        expect(dto.points).toEqual([]);
        expect(dto.pointsTotal).toBe(points.length);
        const json = JSON.stringify(dto);
        expect(json).not.toMatch(/latitude|longitude|altitude/);
        // Any coordinate with 3+ decimals is specific enough that it must not appear anywhere.
        const specific = points
          .flatMap(([lon, lat]) => [String(lon), String(lat)])
          .filter((text) => /\.\d{3,}/.test(text));
        for (const text of specific) expect(json).not.toContain(text);
      })
    );
  });
});

describe("checkTrackRange", () => {
  it("accepts start before end and refuses an empty or reversed range", () => {
    expect(() => {
      checkTrackRange(1, 2);
    }).not.toThrow();
    for (const [start, end] of [
      [2, 2],
      [3, 2]
    ] as const) {
      let error: VrmError | undefined;
      try {
        checkTrackRange(start, end);
      } catch (caught) {
        error = caught as VrmError;
      }
      expect([error?.code, error?.message]).toEqual([
        "bad_request",
        "Invalid vrm_get_gps_track arguments: start must be before end"
      ]);
    }
  });
});

describe("toSiteLocationDto", () => {
  const demo = SiteLocationResponse.parse(loadFixture("location", "installation-extended").body);
  const site = (extended: unknown) =>
    SiteLocationResponse.parse({ success: true, records: [{ idSite: 5, name: "Boat", extended }] });

  it("hides the live demo position by default", () => {
    const dto = toSiteLocationDto(demo, { idSite: 151734, precision: "none" });
    expect(SiteLocationDto.parse(dto)).toEqual(dto);
    expect(dto).toEqual({
      idSite: 151734,
      timeZone: "Africa/Casablanca",
      name: "35ft Yacht",
      precision: "none",
      latitude: null,
      longitude: null,
      ts: null,
      note: "Coordinates hidden: VRM_LOCATION_PRECISION is none (the default). The operator can set city (about 1 km) or exact."
    });
  });

  it("rounds the live demo position at city and passes it through at exact", () => {
    expect(toSiteLocationDto(demo, { idSite: 151734, precision: "city" })).toMatchObject({
      latitude: 44.72,
      longitude: -2.11
    });
    expect(toSiteLocationDto(demo, { idSite: 151734, precision: "exact" })).toMatchObject({
      latitude: 44.7155,
      longitude: -2.10938,
      note: null
    });
  });

  it("gives the fix time only when coordinates are shown and the time is plausible", () => {
    const fixed = site([
      { code: "lt", rawValue: "10.5", timestamp: 1796600000 },
      { code: "lg", rawValue: 20.25, timestamp: null }
    ]);
    expect(toSiteLocationDto(fixed, { idSite: 5, precision: "exact" }).ts).toBe("2026-12-06T23:33:20+00:00");
    expect(toSiteLocationDto(fixed, { idSite: 5, precision: "none" }).ts).toBeNull();
    const lonTime = site([
      { code: "lt", rawValue: 1 },
      { code: "lg", rawValue: 2, timestamp: 1796600000 }
    ]);
    expect(toSiteLocationDto(lonTime, { idSite: 5, precision: "exact" }).ts).toBe(
      formatLocalIso(1796600000 * 1000, "UTC")
    );
    const ancient = site([
      { code: "lt", rawValue: 1, timestamp: 5 },
      { code: "lg", rawValue: 2 }
    ]);
    expect(toSiteLocationDto(ancient, { idSite: 5, precision: "exact" }).ts).toBeNull();
  });

  it("says so when VRM has no position, and nulls a missing name", () => {
    for (const extended of [
      undefined,
      null,
      [{ code: "lt", rawValue: 1 }],
      [{ code: "lg", rawValue: 1 }],
      [{ code: "x", rawValue: 1 }]
    ]) {
      const dto = toSiteLocationDto(SiteLocationResponse.parse({ success: true, records: [{ idSite: 5, extended }] }), {
        idSite: 5,
        precision: "exact"
      });
      expect([dto.latitude, dto.name, dto.note]).toEqual([
        null,
        null,
        "VRM reports no GPS position for this installation."
      ]);
    }
  });

  it("throws not_found when the user has no such site", () => {
    let error: VrmError | undefined;
    try {
      toSiteLocationDto(site([]), { idSite: 6, precision: "exact" });
    } catch (caught) {
      error = caught as VrmError;
    }
    expect([error?.code, error?.message]).toEqual([
      "not_found",
      "This user has no such installation: idSite 6 is not in the user's installation list"
    ]);
  });
});

describe("locationAttributeKind", () => {
  it("knows the VRM GPS codes, case-insensitively", () => {
    expect(["lt", "LT", "Lat", "latitude"].map((code) => locationAttributeKind(code))).toEqual(
      Array(4).fill("latitude")
    );
    expect(["lg", "LG", "lng", "LON", "Longitude"].map((code) => locationAttributeKind(code))).toEqual(
      Array(5).fill("longitude")
    );
    expect(["altitude", "speed", "GpsSpeed", "course", "HEADING"].map((code) => locationAttributeKind(code))).toEqual(
      Array(5).fill("other")
    );
  });

  it("recognises latitude and longitude by format or unit when the code is unknown", () => {
    expect(locationAttributeKind("x", "%.5F LAT")).toBe("latitude");
    expect(locationAttributeKind("x", "lng")).toBe("longitude");
    expect(locationAttributeKind("x", "%.5F LON")).toBe("longitude");
  });

  it("recognises location by VRM's description", () => {
    expect(locationAttributeKind("x", null, "Latitude")).toBe("latitude");
    expect(locationAttributeKind("x", "%s", "LONGITUDE of the boat")).toBe("longitude");
    expect(
      ["Altitude", "Course over ground", "Heading", "GPS speed"].map((label) => locationAttributeKind("x", null, label))
    ).toEqual(Array(4).fill("other"));
  });

  it("does not flag ordinary attributes (regression: ALT is the battery low-temperature alarm)", () => {
    expect(locationAttributeKind("ALT", "%s", "Low battery temperature alarm")).toBeNull();
    expect(locationAttributeKind("V", "%.2F V", "Voltage")).toBeNull();
    expect(locationAttributeKind("x", "%.1F LATCH", "Latch state")).toBeNull();
    expect(locationAttributeKind("constructor")).toBeNull();
    expect(locationAttributeKind(null, undefined, undefined)).toBeNull();
    expect(locationAttributeKind(undefined)).toBeNull();
  });

  it("isLocationAttribute is the boolean form", () => {
    expect([
      isLocationAttribute("lt"),
      isLocationAttribute("altitude"),
      isLocationAttribute("V", "%.2F V", "Voltage")
    ]).toEqual([true, true, false]);
  });
});

describe("locationAction", () => {
  it.each([
    [null, "none", "show"],
    [null, "city", "show"],
    ["latitude", "exact", "show"],
    ["other", "exact", "show"],
    ["latitude", "city", "round"],
    ["longitude", "city", "round"],
    ["other", "city", "drop"],
    ["latitude", "none", "drop"],
    ["longitude", "none", "drop"],
    ["other", "none", "drop"]
  ] as const)("%s at %s -> %s", (kind, precision, action) => {
    expect(locationAction(kind, precision)).toBe(action);
  });
});

describe("cityRound", () => {
  it("rounds to 2 decimals and keeps null", () => {
    expect(cityRound(47.123456)).toBe(47.12);
    expect(cityRound(-0.39291)).toBe(-0.39);
    expect(cityRound(null)).toBeNull();
  });
});

describe("assertNoLocationCodes", () => {
  const refused = (codes: readonly string[] | undefined, precision: LocationPrecision) => {
    try {
      assertNoLocationCodes("vrm_x", codes, precision);
      return undefined;
    } catch (error) {
      return error as VrmError;
    }
  };

  it("refuses location codes below exact and names only them", () => {
    for (const precision of ["none", "city"] as const) {
      const error = refused(["bs", "lt", "Longitude", "V"], precision);
      expect(error).toMatchObject({
        code: "bad_request",
        what: "Invalid vrm_x arguments",
        why: `attributeCodes lt, Longitude are location data; VRM_LOCATION_PRECISION is ${precision}`
      });
      expect(error?.hint).toMatch(/vrm_get_site_location.*VRM_LOCATION_PRECISION=exact/);
    }
  });

  it("allows anything at exact, and ordinary or absent codes below it", () => {
    expect(refused(["lt", "lg"], "exact")).toBeUndefined();
    expect(refused(["bs", "V"], "none")).toBeUndefined();
    expect(refused([], "none")).toBeUndefined();
    expect(refused(undefined, "none")).toBeUndefined();
  });
});
