/**
 * Alarms tools through a real MCP client against the fake VRM: contract tests on fixtures with
 * provenance, the empty-history success path, paging, epoch guards, the error matrix, the site
 * allowlist and personal data.
 */
import { describe, expect, it } from "vitest";
import { callError, callOk, callTool, ERROR_CASES, expectSiteRefused } from "../../test/support-c/call-tool.js";
import { loadFixture } from "../../test/support/fixtures.js";
import { registrationHost } from "../../test/support/host.js";
import { register } from "./alarms.js";
import type { ToolCall } from "../../test/support-c/call-tool.js";
import { structuredOf } from "../../test/support/tool-error.js";

/** retryable per error code (src/vrm/errors.ts defaults; no tool here overrides them). */
const RETRYABLE: Readonly<Record<string, boolean>> = {
  auth: false,
  forbidden: false,
  not_found: false,
  rate_limited: true,
  upstream_unavailable: true,
  api_error: false
};

/** Input-schema rejections come from the SDK: text only, no structuredContent. */
function expectInputError(call: ToolCall, tool: string, detail: string): void {
  expect(call.result.isError).toBe(true);
  expect(structuredOf(call.result)).toBeUndefined();
  expect((call.result.content as { text: string }[])[0]?.text).toBe(
    `Input validation error: Invalid arguments for tool ${tool}: ${detail}`
  );
  expect(call.server.fake.requests).toHaveLength(0);
}

const LOG = loadFixture("alarms", "alarm-log");
const LOG_PAGE2 = loadFixture("alarms", "alarm-log-page2");
const LOG_EMPTY = loadFixture("alarms", "alarm-log-empty");
const RULES = loadFixture("alarms", "rules");
const RULES_FORBIDDEN = loadFixture("alarms", "rules-forbidden");
const SITE = 151734;
const LOG_PATH = `/installations/${SITE}/alarm-log`;
const RULES_PATH = `/installations/${SITE}/alarms`;

describe("vrm_get_alarm_log", () => {
  it("returns the fault history of the demo site (contract test)", async () => {
    expect(LOG.provenance.kind).toBe("demo-live");
    const { structured, server } = await callOk(
      "vrm_get_alarm_log",
      { idSite: SITE, timeZone: "Europe/Amsterdam" },
      (fake) => fake.on("GET", LOG_PATH, { json: LOG.body })
    );
    const request = server.fake.requestsTo(LOG_PATH)[0];
    expect(Object.fromEntries(request?.query ?? [])).toEqual({ page: "1", count: "100" });
    expect(structured.data.idSite).toBe(SITE);
    expect(structured.data.activeCount).toBe(0);
    expect(structured.data.timeZone).toBe("Europe/Amsterdam");
    expect(structured.data.events).toHaveLength(9);
    expect(structured.data.events[0]).toEqual({
      idAlarm: 1012027262,
      description: "State of charge",
      device: "Battery Monitor",
      deviceName: null,
      instance: 288,
      type: "float",
      value: null,
      idDataAttribute: 51,
      active: false,
      started: "2025-06-26T18:40:30+02:00",
      cleared: "2025-07-07T21:03:10+02:00",
      durationS: 958960
    });
    expect(structured.data.events[1]).toMatchObject({ type: "alarm monitor", value: "Not available", durationS: 20 });
    // 9 records match in total and all fit on page 1.
    expect(structured.data.paging).toEqual({ page: 1, count: 100, total: 9, nextPage: null });
    expect(structured.meta).toMatchObject({ demo: false, stale: false });
  });

  it("pages through the history and converts a millisecond window to seconds", async () => {
    const { structured, server } = await callOk(
      "vrm_get_alarm_log",
      { idSite: SITE, page: 2, count: 5, start: 1_640_995_200_000, end: 1_672_531_200 },
      (fake) => fake.on("GET", LOG_PATH, { json: LOG_PAGE2.body })
    );
    expect(Object.fromEntries(server.fake.requestsTo(LOG_PATH)[0]?.query ?? [])).toEqual({
      start: "1640995200",
      end: "1672531200",
      page: "2",
      count: "5"
    });
    expect(structured.data.events).toHaveLength(4);
    expect(structured.data.timeZone).toBe("UTC");
    expect(structured.data.events[0].started).toMatch(/\+00:00$/);
    expect(structured.data.paging).toEqual({ page: 2, count: 5, total: 9, nextPage: null });
  });

  it("treats VRM's no_results_found as an empty history, not an error", async () => {
    expect(LOG_EMPTY.provenance.kind).toBe("demo-live");
    const { structured } = await callOk("vrm_get_alarm_log", { idSite: SITE, start: 946_684_800 }, (fake) =>
      fake.on("GET", LOG_PATH, { json: LOG_EMPTY.body })
    );
    expect(structured.data).toEqual({
      idSite: SITE,
      timeZone: "UTC",
      activeCount: 0,
      events: [],
      paging: { page: 1, count: 100, total: 0, nextPage: null }
    });
  });

  it("puts active events first and runs their duration to now", async () => {
    const records = [
      { idAlarm: 1, started: 1_796_000_000, cleared: 1_796_000_060, isActive: 0, description: "Old" },
      { idAlarm: 2, started: 1_796_640_000, cleared: null, isActive: 1, description: "Grid lost alarm" }
    ];
    const { structured } = await callOk("vrm_get_alarm_log", { idSite: SITE }, (fake) =>
      fake.on("GET", LOG_PATH, { json: { success: true, records, num_records: 2 } })
    );
    expect(structured.data.activeCount).toBe(1);
    expect(structured.data.events.map((event: { idAlarm: number }) => event.idAlarm)).toEqual([2, 1]);
    // The fake clock stands at 2026-12-07T12:00:00Z = 1796644800.
    expect(structured.data.events[0]).toMatchObject({ active: true, cleared: null, durationS: 4800 });
  });

  it("refuses an end without a start, a reversed window and an implausible start before calling VRM", async () => {
    for (const [args, message, why] of [
      [{ end: 1_700_000_000 }, "Invalid end", "end needs start; VRM ignores end on its own"],
      [{ start: 1_700_000_000, end: 1_600_000_000 }, "Invalid end", "end is before start"],
      [{ start: 5 }, "Invalid start", "5 is not a Unix time between 2000 and 2100 (seconds or milliseconds)"]
    ] as const) {
      const call = await callTool("vrm_get_alarm_log", { idSite: SITE, ...args });
      expect(call.result.isError).toBe(true);
      expect(call.structured.error).toMatchObject({ code: "bad_request", message, why, retryable: false });
      expect(call.server.fake.requests).toHaveLength(0);
    }
  });

  it("rejects an unknown time zone and out-of-range paging at the input schema", async () => {
    for (const [args, detail] of [
      [{ timeZone: "Mars/Olympus" }, "timeZone: not a known IANA time zone"],
      [{ count: 1001 }, "count: Too big: expected number to be <=1000"],
      [{ page: 0 }, "page: Too small: expected number to be >=1"],
      [{ idSite: -1 }, "idSite: Too small: expected number to be >0"]
    ] as const) {
      expectInputError(await callTool("vrm_get_alarm_log", { idSite: SITE, ...args }), "vrm_get_alarm_log", detail);
    }
  });

  it.each(ERROR_CASES)("maps VRM $label to $code", async (errorCase) => {
    const error = await callError("vrm_get_alarm_log", { idSite: SITE }, LOG_PATH, errorCase);
    expect(error.retryable).toBe(RETRYABLE[errorCase.code]);
  });

  it("refuses a site outside VRM_ALLOWED_SITES", async () => {
    await expectSiteRefused("vrm_get_alarm_log", { idSite: SITE });
  });
});

describe("vrm_get_alarm_rules", () => {
  it("returns configured rules joined with their attribute and device (contract test)", async () => {
    expect(RULES.provenance.kind).toBe("spec-example");
    const { structured, result } = await callOk("vrm_get_alarm_rules", { idSite: SITE }, (fake) =>
      fake.on("GET", RULES_PATH, { json: RULES.body })
    );
    expect(structured.data).toEqual({
      idSite: SITE,
      locationWithheld: 0,
      rules: [
        {
          idDataAttribute: 630,
          code: "bv",
          description: "Battery voltage",
          unit: "V",
          device: "Gateway",
          instance: 0,
          enabled: true,
          notifyAfterS: 60,
          lowAlarm: 0,
          lowAlarmHysteresis: 0.2,
          highAlarm: 2,
          highAlarmHysteresis: 2,
          enumValues: null
        },
        {
          idDataAttribute: 185,
          code: "bPOR",
          description: "Off reason",
          unit: null,
          device: "Roof MPPT",
          instance: 0,
          enabled: true,
          notifyAfterS: 3600,
          lowAlarm: null,
          lowAlarmHysteresis: null,
          highAlarm: null,
          highAlarmHysteresis: null,
          enumValues: [0]
        }
      ],
      notifiedUserCount: 1
    });
    // Recipients are counted, never listed.
    const text = JSON.stringify(result);
    for (const personal of ["user@email.com", "jane@example.com", "John Doe", "Jane Roe", "gravatar"]) {
      expect(text).not.toContain(personal);
    }
  });

  it("explains the demo 403 with a pointer to the alarm history", async () => {
    expect(RULES_FORBIDDEN.provenance.kind).toBe("demo-live");
    const call = await callTool("vrm_get_alarm_rules", { idSite: SITE }, (fake) =>
      fake.on("GET", RULES_PATH, { status: RULES_FORBIDDEN.status ?? 403, json: RULES_FORBIDDEN.body })
    );
    expect(call.structured.error).toMatchObject({
      code: "forbidden",
      retryable: false,
      hint: "Alarm rules need admin rights on the site.",
      nextTool: "vrm_get_alarm_log"
    });
  });

  it.each(ERROR_CASES)("maps VRM $label to $code", async (errorCase) => {
    const error = await callError("vrm_get_alarm_rules", { idSite: SITE }, RULES_PATH, errorCase);
    expect(error.retryable).toBe(RETRYABLE[errorCase.code]);
  });

  it("refuses a site outside VRM_ALLOWED_SITES", async () => {
    await expectSiteRefused("vrm_get_alarm_rules", { idSite: SITE });
  });
});

describe("alarms domain", () => {
  it("registers the history and the rules in the alarms toolset, with no legacy tool left", () => {
    const host = registrationHost();
    register(host);
    expect(host.queued.map((tool) => [tool.name, tool.toolset])).toEqual([
      ["vrm_get_alarm_log", "alarms"],
      ["vrm_get_alarm_rules", "alarms"]
    ]);
    for (const tool of host.queued) expect(tool.output.shape).not.toHaveProperty("endpoint");
  });
});
