import { beforeEach, describe, expect, it } from "vitest";
import { loadFixture } from "../../../test/support/fixtures.js";
import { fakeVrmClient, sentQuery } from "../../../test/support-c/vrm.js";
import { DataAttributesResponse, getDataAttributes, getDiagnostics, getFirmwares } from "./diagnostics.js";
import type { FakeVrm } from "../../../test/support/fake-vrm.js";
import type { VrmHttp } from "../http.js";

const DIAG_PATH = "/installations/42/diagnostics";
let fake: FakeVrm;
let vrm: VrmHttp;

beforeEach(() => {
  ({ fake, vrm } = fakeVrmClient());
});

describe("getDiagnostics", () => {
  it("sends page and count and returns the records with the total", async () => {
    fake.on("GET", DIAG_PATH, { json: loadFixture("diagnostics", "diagnostics").body });
    const page = await getDiagnostics(vrm, 42, { page: 2, count: 50 });
    expect(sentQuery(fake, DIAG_PATH)).toEqual({ page: "2", count: "50" });
    expect(page.records.map((record) => record.code)).toEqual(["IV1", "bs", "ScS"]);
    expect(page.total).toBe(3);
  });

  it("normalises the spec's single-object records to an array and a missing total to null", async () => {
    fake.on("GET", DIAG_PATH, { json: { success: true, records: { code: "bs", timestamp: 1 } } });
    expect(await getDiagnostics(vrm, 42, { page: 1, count: 1 })).toEqual({
      records: [{ code: "bs", timestamp: 1 }],
      total: null
    });
  });
});

describe("getDataAttributes", () => {
  it("calls GET /data-attributes without parameters and turns the keyed object into a list", async () => {
    fake.on("GET", "/data-attributes", { json: loadFixture("diagnostics", "data-attributes").body });
    const attributes = await getDataAttributes(vrm);
    expect(fake.requests.map((r) => r.url)).toEqual(["https://vrm.fake.test/v2/data-attributes"]);
    expect(attributes[0]).toEqual({
      idDataAttribute: 1,
      code: "IV1",
      dataType: "float",
      description: "Input voltage phase 1",
      formatWithUnit: "%.0F V"
    });
  });

  it("ignores keys that are not ids and rejects a malformed attribute", () => {
    expect(DataAttributesResponse.parse({ success: true, "7": { code: "x" } })).toEqual([
      { idDataAttribute: 7, code: "x" }
    ]);
    expect(DataAttributesResponse.parse({ x7: { code: "y" }, "7x": { code: "z" } })).toEqual([]);
    expect(DataAttributesResponse.safeParse({ "7": "not an object" }).success).toBe(false);
    expect(DataAttributesResponse.safeParse({ "7a": "ignored", "07": { code: 5 } }).success).toBe(false);
  });
});

describe("getFirmwares", () => {
  it("sends both required parameters and returns the list", async () => {
    fake.on("GET", "/firmwares", { json: loadFixture("diagnostics", "firmwares").body });
    const firmwares = await getFirmwares(vrm, { feedChannel: "release", victronConnectVersion: "6.10" });
    expect(sentQuery(fake, "/firmwares")).toEqual({ feedChannel: "release", victronConnectVersion: "6.10" });
    expect(firmwares.map((firmware) => firmware.idProduct)).toEqual(["0xA320", "0xA321", "0xA322", "0xA323"]);
    expect(firmwares[0]).not.toHaveProperty("downloadUrl");
  });
});
