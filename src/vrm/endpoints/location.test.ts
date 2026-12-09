import { beforeEach, describe, expect, it } from "vitest";
import { ManualClock } from "../../../test/support/clock.js";
import { FAKE_BASE_URLS, FakeVrm } from "../../../test/support/fake-vrm.js";
import { loadFixture } from "../../../test/support/fixtures.js";
import { VrmHttp } from "../http.js";
import { getGpsTrack, getSiteLocation, SiteLocationResponse } from "./location.js";
import type { VrmError } from "../errors.js";

const SITE = 151734;
const GPS = `/installations/${SITE}/gps-download`;
const KML_TYPE = { "content-type": "application/vnd.google-earth.kml+xml" };

let fake: FakeVrm;
let vrm: VrmHttp;

beforeEach(() => {
  fake = new FakeVrm();
  vrm = new VrmHttp({
    auth: { kind: "token", token: "tok-abcdef", tokenKind: "Token" },
    timeoutMs: 1000,
    cache: false,
    testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS, clock: new ManualClock() }
  });
});

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => error as VrmError
  );

describe("getGpsTrack", () => {
  it("sends start and end and returns the KML text (live demo body)", async () => {
    const fixture = loadFixture("location", "gps-empty");
    expect(fixture.provenance.kind).toBe("demo-live");
    fake.on("GET", GPS, { body: fixture.body as string, headers: KML_TYPE });
    const response = await getGpsTrack(vrm, { idSite: SITE, start: 1794000000, end: 1796600000 });
    expect(response.data).toBe(fixture.body);
    expect(response.contentType).toBe(KML_TYPE["content-type"]);
    const [request] = fake.requests;
    expect(request?.path).toBe(GPS);
    expect(Object.fromEntries(request?.query ?? [])).toEqual({ start: "1794000000", end: "1796600000" });
  });

  it("accepts a <kml> root with attributes or without a namespace", async () => {
    fake.on("GET", GPS, { body: "<kml>\n</kml>", headers: KML_TYPE });
    expect((await getGpsTrack(vrm, { idSite: SITE, start: 1, end: 2 })).data).toBe("<kml>\n</kml>");
  });

  it("turns a JSON success:false sent with HTTP 200 into api_error with VRM's words", async () => {
    fake.on("GET", GPS, { body: JSON.stringify({ success: false, errors: "No GPS data" }), headers: KML_TYPE });
    const error = await failure(getGpsTrack(vrm, { idSite: SITE, start: 1, end: 2 }));
    // httpStatus (B2-I regression): the error contract reports the status the failure came with.
    expect([error?.code, error?.why, error?.route, error?.httpStatus]).toEqual([
      "api_error",
      "No GPS data",
      "installations.gpsDownload",
      200
    ]);
  });

  it("uses a generic reason when the JSON failure has no message", async () => {
    fake.on("GET", GPS, { body: JSON.stringify({ success: false, errors: ["a"] }), headers: KML_TYPE });
    expect((await failure(getGpsTrack(vrm, { idSite: SITE, start: 1, end: 2 })))?.why).toBe("success: false");
  });

  it("refuses anything that is not KML as invalid_response", async () => {
    for (const body of ['{"success":true}', "not xml at all", "<kmlx></kmlx>"]) {
      fake.on("GET", GPS, { body, headers: KML_TYPE });
      const error = await failure(getGpsTrack(vrm, { idSite: SITE, start: 1, end: 2 }));
      expect([error?.code, error?.why, error?.route, error?.httpStatus], body).toEqual([
        "invalid_response",
        "expected a KML document from gps-download",
        "installations.gpsDownload",
        200
      ]);
    }
  });

  it("maps VRM's 422 for missing bounds to bad_request", async () => {
    fake.on("GET", GPS, {
      status: 422,
      json: { success: false, errors: "Missing parameters; start & end are required" }
    });
    expect((await failure(getGpsTrack(vrm, { idSite: SITE, start: 1, end: 2 })))?.code).toBe("bad_request");
  });
});

describe("getSiteLocation", () => {
  it("asks for the one site with extended attributes and validates the live demo record", async () => {
    const fixture = loadFixture("location", "installation-extended");
    fake.on("GET", "/users/22/installations", { json: fixture.body });
    const response = await getSiteLocation(vrm, { idUser: 22, idSite: SITE });
    expect(response.data).toEqual(SiteLocationResponse.parse(fixture.body));
    expect(Object.fromEntries(fake.requests[0]?.query ?? [])).toEqual({ idSite: String(SITE), extended: "1" });
  });

  it("turns an unexpected shape into invalid_response", async () => {
    fake.on("GET", "/users/22/installations", { json: { success: true, records: {} } });
    expect((await failure(getSiteLocation(vrm, { idUser: 22, idSite: SITE })))?.code).toBe("invalid_response");
  });
});
