import { beforeEach, describe, expect, it } from "vitest";
import { loadFixture } from "../../../test/support/fixtures.js";
import { fakeVrmClient, sentQuery } from "../../../test/support-c/vrm.js";
import { VrmError } from "../errors.js";
import { AlarmLogResponse, AlarmRulesResponse, getAlarmLog, getAlarmRules, isNoResults } from "./alarms.js";
import type { FakeVrm } from "../../../test/support/fake-vrm.js";
import type { VrmHttp } from "../http.js";

const LOG_PATH = "/installations/42/alarm-log";
let fake: FakeVrm;
let vrm: VrmHttp;

beforeEach(() => {
  ({ fake, vrm } = fakeVrmClient());
});

describe("getAlarmLog", () => {
  it("sends the window and paging as query parameters and returns records with the total", async () => {
    const fixture = loadFixture("alarms", "alarm-log");
    fake.on("GET", LOG_PATH, { json: fixture.body });
    const page = await getAlarmLog(vrm, 42, { start: 1, end: 2, page: 3, count: 4 });
    expect(sentQuery(fake, LOG_PATH)).toEqual({ start: "1", end: "2", page: "3", count: "4" });
    expect(page.total).toBe(9);
    expect(page.records).toEqual(AlarmLogResponse.parse(fixture.body).records);
  });

  it("omits an unset window and reports an unknown total as null", async () => {
    fake.on("GET", LOG_PATH, { json: { success: true, records: [] } });
    expect(await getAlarmLog(vrm, 42, { page: 1, count: 100 })).toEqual({ records: [], total: null });
    expect(sentQuery(fake, LOG_PATH)).toEqual({ page: "1", count: "100" });
  });

  it("turns VRM's documented no_results_found answer into an empty page", async () => {
    fake.on("GET", LOG_PATH, { json: loadFixture("alarms", "alarm-log-empty").body });
    expect(await getAlarmLog(vrm, 42, { page: 1, count: 100 })).toEqual({ records: [], total: 0 });
  });

  it("propagates every other failure", async () => {
    fake.on("GET", LOG_PATH, { json: { success: false, errors: "x", error_code: "other" } });
    await expect(getAlarmLog(vrm, 42, { page: 1, count: 1 })).rejects.toMatchObject({ code: "api_error" });
    fake.on("GET", LOG_PATH, { status: 400, json: { success: false, errors: "x", error_code: "no_results_found" } });
    await expect(getAlarmLog(vrm, 42, { page: 1, count: 1 })).rejects.toMatchObject({ code: "bad_request" });
  });

  it("accepts both the spec's integer type and the live string type, and rejects a record without started", () => {
    const record = { idAlarm: 1, started: 1_700_000_000 };
    expect(AlarmLogResponse.safeParse({ success: true, records: [{ ...record, type: 2 }] }).success).toBe(true);
    expect(AlarmLogResponse.safeParse({ success: true, records: [{ ...record, type: "float" }] }).success).toBe(true);
    expect(AlarmLogResponse.safeParse({ success: true, records: [{ idAlarm: 1 }] }).success).toBe(false);
  });
});

describe("isNoResults", () => {
  it("matches only an api_error carrying error_code no_results_found", () => {
    expect(isNoResults(new VrmError("api_error", { vrmErrorCode: "no_results_found" }))).toBe(true);
    expect(isNoResults(new VrmError("api_error", { vrmErrorCode: "forbidden" }))).toBe(false);
    expect(isNoResults(new VrmError("not_found", { vrmErrorCode: "no_results_found" }))).toBe(false);
    expect(isNoResults(new Error("no_results_found"))).toBe(false);
  });
});

describe("AlarmRulesResponse", () => {
  it("defaults missing or null lists to empty arrays", () => {
    expect(AlarmRulesResponse.parse({ success: true, alarms: [] })).toEqual({
      success: true,
      alarms: [],
      devices: [],
      users: [],
      attributes: []
    });
    const nulls = { success: true, alarms: [], devices: null, users: null, attributes: null };
    expect(AlarmRulesResponse.parse(nulls)).toMatchObject({ devices: [], users: [], attributes: [] });
  });
});

describe("getAlarmRules", () => {
  it("calls GET /installations/{idSite}/alarms and keeps no personal data of other users", async () => {
    const fixture = loadFixture("alarms", "rules");
    fake.on("GET", "/installations/42/alarms", { json: fixture.body });
    const rules = await getAlarmRules(vrm, 42);
    expect(fake.requests.map((r) => `${r.method} ${r.path}`)).toEqual(["GET /installations/42/alarms"]);
    expect(rules).toEqual(AlarmRulesResponse.parse(fixture.body));
    expect(rules.users).toEqual([{ receivesAlarmNotifications: 0 }, { receivesAlarmNotifications: 1 }]);
  });
});
