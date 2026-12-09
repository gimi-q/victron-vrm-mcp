/**
 * Location tools through a real MCP client: opt-in listing, VRM_LOCATION_PRECISION applied end to
 * end (none by default), the required start/end for gps-download, the error matrix, the site
 * allowlist and token leaks. Parsing and rounding are tested in src/dto/location.test.ts.
 */
import { describe, expect, it } from "vitest";
import { connectHttp } from "../../test/support/clients.js";
import { assertMatchesOutputSchema } from "../../test/support/contract.js";
import { loadFixture } from "../../test/support/fixtures.js";
import { registrationHost } from "../../test/support/host.js";
import { TEST_TOKEN, testServer } from "../../test/support/server.js";
import { register } from "./location.js";
import type { FakeReply } from "../../test/support/fake-vrm.js";
import { structuredOf } from "../../test/support/tool-error.js";

const SITE = 151734;
const GPS = `/installations/${SITE}/gps-download`;
const KML_TYPE = { "content-type": "application/vnd.google-earth.kml+xml" };
const ENV = { VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: "location" };
/** Written from the KML 2.2 standard (gx:Track); the demo site has no recorded track. */
const TRACK =
  '<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2"><Document><Placemark><gx:Track>' +
  "<when>2026-12-01T10:00:00Z</when><when>2026-12-01T10:05:00Z</when>" +
  "<gx:coord>-2.109381 44.715512 3</gx:coord><gx:coord>-2.0951 44.7234 4</gx:coord>" +
  "</gx:Track></Placemark></Document></kml>";
const EXTENDED = loadFixture("location", "installation-extended");
const NONE_NOTE =
  "Coordinates hidden: VRM_LOCATION_PRECISION is none (the default). The operator can set city (about 1 km) or exact.";
const RANGE = { start: "2026-11-30T00:53:20+00:00", end: "2026-12-06T23:33:20+00:00" };

/** A gx:Track of n points, one minute apart from 2026-12-01T10:00Z, drifting 0.000001 degree per point. */
function track(n: number): string {
  const whens = Array.from(
    { length: n },
    (_, i) => `<when>${new Date(Date.UTC(2026, 11, 1, 10) + i * 60_000).toISOString()}</when>`
  );
  const coords = Array.from({ length: n }, (_, i) => `<gx:coord>-2.${100000 + i} 44.${700000 + i} ${i}</gx:coord>`);
  return (
    '<kml xmlns="http://www.opengis.net/kml/2.2" xmlns:gx="http://www.google.com/kml/ext/2.2"><Document><Placemark>' +
    `<gx:Track>${whens.join("")}${coords.join("")}</gx:Track></Placemark></Document></kml>`
  );
}

async function connect(name: string, env: Record<string, string>) {
  const server = testServer(env);
  const { client, close } = await connectHttp(server.factory, "modern");
  const { tools } = await client.listTools();
  const call = async (args: Record<string, unknown>) => {
    try {
      return await client.callTool({ name, arguments: args });
    } finally {
      await close();
    }
  };
  return { server, tools, tool: tools.find((candidate) => candidate.name === name), call };
}

interface Data {
  data: Record<string, unknown>;
}
interface ErrorStructured {
  error: { code: string; retryable: boolean; retryAfterSeconds?: number; hint: string; message: string; why?: string };
}

describe("vrm_get_gps_track", () => {
  it("hides coordinates by default and keeps counts and times (contract test)", async () => {
    const { server, tool, call } = await connect("vrm_get_gps_track", ENV);
    server.fake.on("GET", GPS, { body: TRACK, headers: KML_TYPE });
    const result = await call({ idSite: SITE, start: 1796000000, end: 1796600000 });
    assertMatchesOutputSchema(tool!, structuredOf(result));
    const { data } = structuredOf(result) as Data;
    expect(data).toEqual({
      idSite: SITE,
      timeZone: "UTC",
      ...RANGE,
      precision: "none",
      pointsTotal: 2,
      downsampled: false,
      firstTs: "2026-12-01T10:00:00+00:00",
      lastTs: "2026-12-01T10:05:00+00:00",
      points: [],
      note: NONE_NOTE
    });
    expect(JSON.stringify(result)).not.toMatch(/44\.71|2\.109/);
    expect(Object.fromEntries(server.fake.requests[0]?.query ?? [])).toEqual({
      start: "1796000000",
      end: "1796600000"
    });
    server.fake.assertNoTokenLeak(result);
  });

  it("rounds to about 1 km with VRM_LOCATION_PRECISION=city", async () => {
    const { server, tool, call } = await connect("vrm_get_gps_track", { ...ENV, VRM_LOCATION_PRECISION: "city" });
    server.fake.on("GET", GPS, { body: TRACK, headers: KML_TYPE });
    const result = await call({ idSite: SITE, start: 1796000000, end: 1796600000 });
    assertMatchesOutputSchema(tool!, structuredOf(result));
    expect((structuredOf(result) as Data).data.points).toEqual([
      { latitude: 44.72, longitude: -2.11, altitudeM: null, ts: "2026-12-01T10:00:00+00:00" },
      { latitude: 44.72, longitude: -2.1, altitudeM: null, ts: "2026-12-01T10:05:00+00:00" }
    ]);
  });

  it("returns VRM's points with VRM_LOCATION_PRECISION=exact and converts millisecond bounds", async () => {
    const { server, call } = await connect("vrm_get_gps_track", { ...ENV, VRM_LOCATION_PRECISION: "exact" });
    server.fake.on("GET", GPS, { body: TRACK, headers: KML_TYPE });
    const result = await call({ idSite: SITE, start: 1796000000000, end: 1796600000000, maxPoints: 2 });
    const { data } = structuredOf(result) as Data;
    expect(data.points).toEqual([
      { latitude: 44.715512, longitude: -2.109381, altitudeM: 3, ts: "2026-12-01T10:00:00+00:00" },
      { latitude: 44.7234, longitude: -2.0951, altitudeM: 4, ts: "2026-12-01T10:05:00+00:00" }
    ]);
    expect([data.downsampled, data.note]).toEqual([false, null]);
    expect(Object.fromEntries(server.fake.requests[0]?.query ?? [])).toEqual({
      start: "1796000000",
      end: "1796600000"
    });
  });

  it("downsamples evenly to maxPoints, keeping the first and last point", async () => {
    const { server, call } = await connect("vrm_get_gps_track", { ...ENV, VRM_LOCATION_PRECISION: "exact" });
    server.fake.on("GET", GPS, { body: track(5), headers: KML_TYPE });
    const result = await call({ idSite: SITE, start: 1796000000, end: 1796600000, maxPoints: 3 });
    const { data } = structuredOf(result) as Data;
    expect(data).toMatchObject({ pointsTotal: 5, downsampled: true, lastTs: "2026-12-01T10:04:00+00:00" });
    expect(data.points).toEqual([
      { latitude: 44.7, longitude: -2.1, altitudeM: 0, ts: "2026-12-01T10:00:00+00:00" },
      { latitude: 44.700002, longitude: -2.100002, altitudeM: 2, ts: "2026-12-01T10:02:00+00:00" },
      { latitude: 44.700004, longitude: -2.100004, altitudeM: 4, ts: "2026-12-01T10:04:00+00:00" }
    ]);
  });

  it("keeps at most 500 points when maxPoints is not given", async () => {
    const { server, call } = await connect("vrm_get_gps_track", { ...ENV, VRM_LOCATION_PRECISION: "exact" });
    server.fake.on("GET", GPS, { body: track(501), headers: KML_TYPE });
    const result = await call({ idSite: SITE, start: 1796000000, end: 1796600000 });
    const { data } = structuredOf(result) as Data;
    expect([data.pointsTotal, (data.points as unknown[]).length, data.downsampled]).toEqual([501, 500, true]);
  });

  it("tells the model how to shrink a track over the output budget", async () => {
    const { server, call } = await connect("vrm_get_gps_track", {
      ...ENV,
      VRM_LOCATION_PRECISION: "exact",
      VRM_MAX_OUTPUT_BYTES: "2000"
    });
    server.fake.on("GET", GPS, { body: track(600), headers: KML_TYPE });
    const result = await call({ idSite: SITE, start: 1796000000, end: 1796600000 });
    expect(result.isError).toBe(true);
    expect((structuredOf(result) as ErrorStructured).error).toMatchObject({
      code: "output_too_large",
      retryable: false,
      hint: "Ask for a shorter range or a lower maxPoints."
    });
  });

  it("reports the live empty demo track", async () => {
    const { server, call } = await connect("vrm_get_gps_track", ENV);
    server.fake.on("GET", GPS, { body: loadFixture("location", "gps-empty").body as string, headers: KML_TYPE });
    const result = await call({ idSite: SITE, start: 1796000000, end: 1796600000 });
    expect((structuredOf(result) as Data).data).toEqual({
      idSite: SITE,
      timeZone: "UTC",
      ...RANGE,
      precision: "none",
      pointsTotal: 0,
      downsampled: false,
      firstTs: null,
      lastTs: null,
      points: [],
      note: `${NONE_NOTE} VRM has no GPS track for this site in the requested range.`
    });
  });

  it("requires start and end at the schema, and start before end before calling VRM", async () => {
    const missing = await connect("vrm_get_gps_track", ENV);
    const noEnd = await missing.call({ idSite: SITE, start: 1796000000 });
    expect(noEnd.isError).toBe(true);
    expect(structuredOf(noEnd)).toBeUndefined();
    expect((noEnd.content as { text: string }[])[0]?.text).toBe(
      "Input validation error: Invalid arguments for tool vrm_get_gps_track: end: Invalid input: expected number, received undefined"
    );
    const reversed = await connect("vrm_get_gps_track", ENV);
    const result = await reversed.call({ idSite: SITE, start: 1796600000, end: 1796000000 });
    expect((structuredOf(result) as ErrorStructured).error).toMatchObject({
      code: "bad_request",
      why: "start must be before end",
      retryable: false
    });
    expect([missing.server.fake.requests, reversed.server.fake.requests]).toEqual([[], []]);
  });

  const failures: [string, FakeReply, string, Partial<ErrorStructured["error"]>][] = [
    ["401", { status: 401, json: { success: false } }, "auth", { retryable: false }],
    ["403", { status: 403, json: { success: false, errors: "forbidden" } }, "forbidden", { retryable: false }],
    ["404", { status: 404, json: { success: false } }, "not_found", { retryable: false }],
    [
      "429",
      { status: 429, headers: { "retry-after": "60" }, json: { success: false } },
      "rate_limited",
      { retryable: true, retryAfterSeconds: 60 }
    ],
    ["502", { status: 502, json: { success: false } }, "upstream_unavailable", { retryable: true }],
    [
      "success:false with 200",
      { body: '{"success":false,"errors":"No data"}', headers: KML_TYPE },
      "api_error",
      { retryable: false, why: "No data" }
    ]
  ];
  for (const [label, reply, code, extra] of failures) {
    it(`maps VRM ${label} to ${code}`, async () => {
      const { server, call } = await connect("vrm_get_gps_track", ENV);
      server.fake.on("GET", GPS, reply);
      const result = await call({ idSite: SITE, start: 1796000000, end: 1796600000 });
      expect(result.isError).toBe(true);
      expect((structuredOf(result) as ErrorStructured).error).toMatchObject({ code, ...extra });
      server.fake.assertNoTokenLeak(result);
    });
  }

  it("refuses a site outside VRM_ALLOWED_SITES without calling VRM", async () => {
    const { server, call } = await connect("vrm_get_gps_track", { ...ENV, VRM_ALLOWED_SITES: "1,2" });
    const result = await call({ idSite: SITE, start: 1796000000, end: 1796600000 });
    expect((structuredOf(result) as ErrorStructured).error.code).toBe("site_not_allowed");
    expect(server.fake.requests).toHaveLength(0);
  });
});

describe("vrm_get_site_location", () => {
  it("hides the live demo position by default (contract test)", async () => {
    const { server, tool, call } = await connect("vrm_get_site_location", ENV);
    server.fake.on("GET", "/users/22/installations", { json: EXTENDED.body });
    const result = await call({ idUser: 22, idSite: SITE });
    assertMatchesOutputSchema(tool!, structuredOf(result));
    expect((structuredOf(result) as Data).data).toEqual({
      idSite: SITE,
      timeZone: "Africa/Casablanca",
      name: "35ft Yacht",
      precision: "none",
      latitude: null,
      longitude: null,
      ts: null,
      note: NONE_NOTE
    });
    expect(JSON.stringify(result)).not.toMatch(/44\.7155|2\.10938/);
    server.fake.assertNoTokenLeak(result);
  });

  it("applies city and exact precision", async () => {
    for (const [precision, latitude, longitude, note] of [
      [
        "city",
        44.72,
        -2.11,
        "Coordinates rounded to 2 decimal places (about 1 km) because VRM_LOCATION_PRECISION is city."
      ],
      ["exact", 44.7155, -2.10938, null]
    ] as const) {
      const { server, call } = await connect("vrm_get_site_location", { ...ENV, VRM_LOCATION_PRECISION: precision });
      server.fake.on("GET", "/users/22/installations", { json: EXTENDED.body });
      const result = await call({ idUser: 22, idSite: SITE });
      // The demo fix carries no timestamp, so ts stays null.
      expect((structuredOf(result) as Data).data).toEqual({
        idSite: SITE,
        timeZone: "Africa/Casablanca",
        name: "35ft Yacht",
        precision,
        latitude,
        longitude,
        ts: null,
        note
      });
      expect(Object.fromEntries(server.fake.requests[0]?.query ?? [])).toEqual({ idSite: String(SITE), extended: "1" });
    }
  });

  it("returns not_found when the user does not have the site", async () => {
    const { server, call } = await connect("vrm_get_site_location", ENV);
    server.fake.on("GET", "/users/22/installations", { json: { success: true, records: [] } });
    const result = await call({ idUser: 22, idSite: SITE });
    expect((structuredOf(result) as ErrorStructured).error).toMatchObject({
      code: "not_found",
      retryable: false,
      why: `idSite ${SITE} is not in the user's installation list`
    });
  });

  it("maps a rights problem to forbidden", async () => {
    const { server, call } = await connect("vrm_get_site_location", ENV);
    server.fake.on("GET", "/users/22/installations", { status: 403, json: { success: false } });
    expect((structuredOf(await call({ idUser: 22, idSite: SITE })) as ErrorStructured).error.code).toBe("forbidden");
  });
});

describe("location toolset", () => {
  it("is opt-in: not listed by default or by VRM_TOOLSETS=all", async () => {
    for (const env of [{ VRM_TOKEN: TEST_TOKEN }, { VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: "all" }]) {
      const { tools, call } = await connect("vrm_get_gps_track", env);
      await call({}).catch(() => undefined);
      expect(tools.map((tool) => tool.name).filter((name) => /gps|location/.test(name))).toEqual([]);
    }
  });

  it("registers both tools in the location toolset", () => {
    const host = registrationHost();
    register(host);
    expect(host.queued.map((tool) => [tool.name, tool.toolset])).toEqual([
      ["vrm_get_gps_track", "location"],
      ["vrm_get_site_location", "location"]
    ]);
  });
});
