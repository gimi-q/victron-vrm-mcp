/**
 * Write tools (ADR-012) through a real MCP client against the fake VRM: one contract test per
 * tool (approved, sent once, read back), and the fault matrix of the approval gate. The default
 * client speaks the 2026-07-28 revision over HTTP (approval by input_required round trips); the
 * legacy push elicitation runs over stdio.
 */
import { describe, expect, it } from "vitest";
import { loadFixture } from "../../test/support/fixtures.js";
import { connect } from "../../test/support/clients.js";
import { assertMatchesOutputSchema } from "../../test/support/contract.js";
import { TEST_TOKEN, testServer } from "../../test/support/server.js";
import { structuredOf } from "../../test/support/tool-error.js";
import {
  APPROVE,
  SITE,
  WRITE_ENV,
  auditsOf,
  callWrite,
  callWriteOk,
  errorOf,
  human,
  scriptSite,
  writesSent
} from "../../test/support/write.js";
import type { FakeReply, FakeVrm } from "../../test/support/fake-vrm.js";
import type { Prompt } from "../../test/support/write.js";

const path = (leaf: string) => `/installations/${SITE}/${leaf}`;
const tags = (user: string[]) => ({ json: { success: true, tags: { user, team: ["bar"] } } });
const OK = { json: { success: true, idSite: SITE } };
/** Modern clients read the state twice before writing (ask, then answer); then once to verify. */
const reads = (before: FakeReply, after: FakeReply): FakeReply[] => [before, before, after];

const LOG = loadFixture("alarms", "alarm-log").body as { records: Record<string, unknown>[] };
const RULES = loadFixture("alarms", "rules").body as Record<string, any>;
const DESS = loadFixture("dess", "settings").body as Record<string, any>;
const INSTALLATION = loadFixture("location", "installation-extended").body as { records: Record<string, unknown>[] };

const activeLog = (active: boolean) => ({
  json: {
    ...LOG,
    records: [{ ...LOG.records[0], idAlarm: 77, isActive: active ? 1 : 0, cleared: active ? null : 1_765_000_000 }]
  }
});
const rulesWith = (alarms: unknown[]) => ({ json: { ...RULES, alarms } });
const FLOAT_RULE = RULES.alarms[0] as Record<string, unknown>;
const ENUM_RULE = RULES.alarms[1] as Record<string, unknown>;
const installation = (fields: Record<string, unknown>) => ({
  json: { success: true, records: [{ ...INSTALLATION.records[0], ...fields }] }
});

function scriptTags(fake: FakeVrm, before: string[], after: string[], method = "PUT", reply: FakeReply = OK) {
  fake.on("GET", path("tags"), ...reads(tags(before), tags(after))).on(method, path("tags"), reply);
}

describe("contract: every write tool asks, sends once and reads back", () => {
  it("vrm_clear_alarm clears an active alarm", async () => {
    const call = await callWriteOk(
      "vrm_clear_alarm",
      { idSite: SITE, idAlarm: 77 },
      {
        script: (fake) =>
          fake
            .on("GET", path("alarm-log"), ...reads(activeLog(true), activeLog(false)))
            .on("POST", path("clear-alarm"), OK)
      }
    );
    assertMatchesOutputSchema(call.tool, call.structured);
    expect(call.structured.data).toMatchObject({
      outcome: "applied",
      approval: "elicitation",
      verified: true,
      changes: [{ field: "active", before: true, after: false, actual: false }]
    });
    expect(call.prompts[0]?.message).toBe(
      'Site "35ft Yacht" (idSite 151734): clear the alarm "State of charge" on "Battery Monitor".\n- Alarm active: on -> off\nApprove to apply it. Declining or cancelling changes nothing.'
    );
    const sent = writesSent(call.server.fake);
    expect(sent.map((request) => `${request.method} ${request.path} ${request.body ?? ""}`)).toEqual([
      `POST ${path("clear-alarm")} {"alarmId":77}`
    ]);
    expect(Object.fromEntries(call.server.fake.requestsTo(path("alarm-log"))[0]?.query ?? [])).toEqual({
      page: "1",
      count: "1000"
    });
  });

  it("vrm_create_alarm_rule creates a float rule in PascalCase", async () => {
    const created = { ...FLOAT_RULE, instance: 1, highAlarm: 14.6, lowAlarm: 11.8, NotifyAfterSeconds: 120 };
    const call = await callWriteOk(
      "vrm_create_alarm_rule",
      { idSite: SITE, idDataAttribute: 630, instance: 1, notifyAfterSeconds: 120, lowAlarm: 11.8, highAlarm: 14.6 },
      {
        script: (fake) =>
          fake
            .on("GET", path("alarms"), ...reads(rulesWith([FLOAT_RULE]), rulesWith([FLOAT_RULE, created])))
            .on("POST", path("alarms"), OK)
      }
    );
    assertMatchesOutputSchema(call.tool, call.structured);
    expect(call.structured.data).toMatchObject({ outcome: "applied", verified: true });
    expect(JSON.parse(writesSent(call.server.fake)[0]?.body ?? "")).toEqual({
      idDataAttribute: 630,
      instance: 1,
      AlarmEnabled: 1,
      NotifyAfterSeconds: 120,
      lowAlarm: 11.8,
      highAlarm: 14.6
    });
    expect(call.prompts[0]?.message).toContain('create the alarm rule on "Battery voltage" (unit "V"), instance 1');
    expect(call.prompts[0]?.message).toContain("- Notify after: (not set) -> 120 s");
  });

  it("vrm_update_alarm_rule updates an enum rule in camelCase and verifies it", async () => {
    const updated = { ...ENUM_RULE, enumValues: [0, 4] };
    const call = await callWriteOk(
      "vrm_update_alarm_rule",
      { idSite: SITE, idDataAttribute: 185, instance: 0, enumValues: [0, 4] },
      {
        env: { ...WRITE_ENV, VRM_LOCATION_PRECISION: "exact" },
        script: (fake) =>
          fake
            .on("GET", path("alarms"), ...reads(rulesWith([ENUM_RULE]), rulesWith([updated])))
            .on("PUT", path("alarms"), OK)
      }
    );
    assertMatchesOutputSchema(call.tool, call.structured);
    expect(call.structured.data).toMatchObject({
      outcome: "applied",
      verified: true,
      changes: [{ field: "enumValues", before: "0", after: "0,4", actual: "0,4" }]
    });
    expect(JSON.parse(writesSent(call.server.fake)[0]?.body ?? "")).toEqual({
      idDataAttribute: 185,
      instance: 0,
      alarmEnabled: 1,
      notifyAfterSeconds: 3600,
      enumValues: [0, 4]
    });
    expect(call.prompts[0]?.message).toContain('update the alarm rule on "Off reason" of "Roof MPPT", instance 0');
  });

  it("vrm_delete_alarm_rule deletes a rule", async () => {
    const call = await callWriteOk(
      "vrm_delete_alarm_rule",
      { idSite: SITE, idDataAttribute: 630, instance: 0 },
      {
        script: (fake) =>
          fake
            .on("GET", path("alarms"), ...reads(rulesWith([FLOAT_RULE]), rulesWith([])))
            .on("DELETE", path("alarms"), OK)
      }
    );
    assertMatchesOutputSchema(call.tool, call.structured);
    expect(call.structured.data).toMatchObject({
      outcome: "applied",
      verified: true,
      changes: [{ field: "exists", before: true, after: false, actual: false }]
    });
    expect(writesSent(call.server.fake)[0]?.body).toBe('{"idDataAttribute":630,"instance":0}');
  });

  it("vrm_add_installation_tag adds a user tag", async () => {
    const call = await callWriteOk(
      "vrm_add_installation_tag",
      { idSite: SITE, tag: "winter" },
      {
        script: (fake) => {
          scriptTags(fake, ["baz"], ["baz", "winter"]);
        }
      }
    );
    assertMatchesOutputSchema(call.tool, call.structured);
    expect(call.structured.data).toMatchObject({ outcome: "applied", verified: true });
    expect(writesSent(call.server.fake)[0]?.body).toBe('{"tag":"winter","source":"user"}');
    expect(call.audits).toEqual([
      {
        tool: "vrm_add_installation_tag",
        idSite: SITE,
        outcome: "applied",
        approval: "elicitation",
        changes: [{ field: "tagged", before: false, after: true }],
        verified: true
      }
    ]);
  });

  it("vrm_remove_installation_tag removes a user tag", async () => {
    const call = await callWriteOk(
      "vrm_remove_installation_tag",
      { idSite: SITE, tag: "baz" },
      {
        script: (fake) => {
          scriptTags(fake, ["baz"], [], "DELETE");
        }
      }
    );
    assertMatchesOutputSchema(call.tool, call.structured);
    expect(call.structured.data).toMatchObject({ outcome: "applied", verified: true });
    expect(writesSent(call.server.fake)[0]?.method).toBe("DELETE");
  });

  it("vrm_set_favorite marks a favourite and says it cannot be verified", async () => {
    const call = await callWriteOk(
      "vrm_set_favorite",
      { idSite: SITE, favorite: true },
      { script: (fake) => fake.on("POST", path("favorite"), OK) }
    );
    assertMatchesOutputSchema(call.tool, call.structured);
    expect(call.structured.data).toMatchObject({
      outcome: "applied",
      verified: null,
      changes: [{ field: "favorite", before: null, after: true, actual: null }],
      message: "VRM accepted the change. VRM offers no way to read this value back, so it is not verified."
    });
    expect(writesSent(call.server.fake)[0]?.body).toBe('{"favorite":1}');
  });

  it("vrm_reset_forecasts resets one forecast and checks the reset time moved", async () => {
    const call = await callWriteOk(
      "vrm_reset_forecasts",
      { idSite: SITE, resetType: "consumption" },
      {
        script: (fake) =>
          fake
            .on(
              "GET",
              path("reset-forecasts"),
              ...reads(
                { json: { success: true, last_reset: 0 } },
                { json: { success: true, last_reset: 1_765_000_000 } }
              )
            )
            .on("POST", path("reset-forecasts"), OK)
      }
    );
    assertMatchesOutputSchema(call.tool, call.structured);
    expect(call.structured.data).toMatchObject({
      outcome: "applied",
      verified: true,
      changes: [{ field: "lastReset", before: null, after: "now", actual: "2025-12-06T05:46:40.000Z" }]
    });
    expect(writesSent(call.server.fake)[0]?.body).toBe('{"resetType":"consumption"}');
    expect(call.server.fake.requestsTo(path("reset-forecasts"))[0]?.query.get("resetType")).toBe("consumption");
    expect(call.structured.data.effects[0]).toMatch(/ignores all consumption history before now/);
  });

  it("vrm_update_site_settings sends only the changed fields, under VRM's names", async () => {
    const call = await callWriteOk(
      "vrm_update_site_settings",
      { idSite: SITE, name: "Barn", realtimeUpdates: true, noDataAlarmTimeout: 3600 },
      {
        script: (fake) =>
          fake
            .on(
              "GET",
              "/users/22/installations",
              installation({}),
              installation({}),
              installation({}),
              installation({}),
              installation({ name: "Barn", noDataAlarmTimeout: 3600 })
            )
            .on("POST", path("settings"), OK)
      }
    );
    assertMatchesOutputSchema(call.tool, call.structured);
    expect(JSON.parse(writesSent(call.server.fake)[0]?.body ?? "")).toEqual({
      description: "Barn",
      noDataAlarmTimeout: 3600
    });
    expect(call.structured.data).toMatchObject({ outcome: "applied", verified: true });
    expect(call.structured.data.changes.map((change: { field: string }) => change.field)).toEqual([
      "name",
      "noDataAlarmTimeout"
    ]);
  });

  it("vrm_update_dynamic_ess_settings sends the whole configuration and spells out the effects (high risk)", async () => {
    const after = { ...DESS, data: { ...DESS.data, gridSell: 0, maxPowerToGrid: 0 } };
    const call = await callWriteOk(
      "vrm_update_dynamic_ess_settings",
      { idSite: SITE, gridSell: false, maxPowerToGrid: 0 },
      {
        script: (fake) =>
          fake
            .on("GET", path("dynamic-ess-settings"), ...reads({ json: DESS }, { json: after }))
            .on("POST", path("dynamic-ess-settings"), OK)
      }
    );
    assertMatchesOutputSchema(call.tool, call.structured);
    expect(call.structured.data).toMatchObject({ outcome: "applied", risk: "high", verified: true });
    const body = JSON.parse(writesSent(call.server.fake)[0]?.body ?? "") as Record<string, unknown>;
    expect(body).toEqual({ ...DESS.data, gridSell: 0, maxPowerToGrid: 0 });
    const message = call.prompts[0]?.message ?? "";
    expect(message.startsWith("HIGH RISK: this changes how the system charges, discharges or uses the grid.\n")).toBe(
      true
    );
    expect(message).toContain("- Sell to grid: on -> off");
    expect(message).toContain("- Max power to grid: 10 kW -> 0 kW");
    expect(message).toContain("Effects:\n- Dynamic ESS will not plan to sell energy to the grid.");
    expect(message).toContain("- Power fed into the grid is planned at no more than 0 kW.");
  });
});

describe("approval answers", () => {
  const tagCall = (answers: Parameters<typeof callWrite>[2]) =>
    callWrite(
      "vrm_add_installation_tag",
      { idSite: SITE, tag: "winter" },
      {
        script: (fake) => {
          scriptTags(fake, ["baz"], ["baz", "winter"]);
        },
        ...answers
      }
    );

  it.each([
    ["decline", [{ action: "decline" }], "declined"],
    ["cancel", [{ action: "cancel" }], "cancelled"],
    ["accept without the tick", [{ action: "accept", content: { approve: false } }], "declined"],
    ["accept with a malformed answer", [{ action: "accept", content: { approve: "yes" } }], "not_approved"],
    ["accept with no content", [{ action: "accept" }], "not_approved"]
  ] as const)("%s (modern): nothing is written and the result says so", async (_label, answers, outcome) => {
    const call = await tagCall({ answers });
    expect(call.result.isError).not.toBe(true);
    expect(call.structured.data).toMatchObject({ outcome, verified: null, approval: "elicitation" });
    expect(call.structured.data.message).toMatch(/Nothing was written/);
    expect(writesSent(call.server.fake)).toEqual([]);
    expect(call.audits).toMatchObject([{ outcome, verified: null }]);
  });

  it.each([
    ["decline", [{ action: "decline" }], "declined"],
    ["cancel", [{ action: "cancel" }], "cancelled"],
    ["accept without the tick", [{ action: "accept", content: { approve: false } }], "declined"],
    ["accept with a malformed answer", [{ action: "accept", content: { approve: "yes" } }], "not_approved"]
  ] as const)("%s (legacy stdio): nothing is written", async (_label, answers, outcome) => {
    const call = await callWrite(
      "vrm_add_installation_tag",
      { idSite: SITE, tag: "winter" },
      {
        era: "legacy",
        transport: "stdio",
        answers,
        script: (fake) => fake.on("GET", path("tags"), tags(["baz"])).on("PUT", path("tags"), OK)
      }
    );
    expect(call.structured.data.outcome).toBe(outcome);
    expect(writesSent(call.server.fake)).toEqual([]);
    expect(call.audits).toHaveLength(1);
  });

  it("legacy approval of a change that went stale while the form was open: refused, nothing written", async () => {
    const call = await callWrite(
      "vrm_add_installation_tag",
      { idSite: SITE, tag: "winter" },
      {
        era: "legacy",
        transport: "stdio",
        script: (fake) =>
          fake.on("GET", path("tags"), tags(["baz"]), tags(["baz", "winter"])).on("PUT", path("tags"), OK)
      }
    );
    expect(call.prompts).toHaveLength(1);
    expect(errorOf(call)).toMatchObject({
      code: "approval_required",
      why: "the site changed while the approval was open, so the approved change is out of date"
    });
    expect(writesSent(call.server.fake)).toEqual([]);
    expect(call.audits).toMatchObject([{ outcome: "refused" }]);
  });

  it("shows a long value to write in full in the approval, and writes exactly that", async () => {
    const notes = `${"Battery bank replaced in March. ".repeat(63).slice(0, 1999)}.`;
    const call = await callWriteOk(
      "vrm_update_site_settings",
      { idSite: SITE, notes },
      {
        era: "legacy",
        transport: "stdio",
        script: (fake) =>
          fake
            .on(
              "GET",
              "/users/22/installations",
              installation({}),
              installation({}),
              installation({}),
              installation({}),
              installation({ notes })
            )
            .on("POST", path("settings"), OK)
      }
    );
    expect(notes).toHaveLength(2000);
    expect(call.prompts[0]?.message).toContain(`- Notes: (not set) -> ${JSON.stringify(notes)}`);
    expect(JSON.parse(writesSent(call.server.fake)[0]?.body ?? "")).toEqual({ notes });
    expect(call.structured.data).toMatchObject({ outcome: "applied", verified: true });
  });

  it("legacy approval that is never answered lapses: timed out, nothing written", async () => {
    const call = await callWrite(
      "vrm_add_installation_tag",
      { idSite: SITE, tag: "winter" },
      {
        era: "legacy",
        transport: "stdio",
        answers: ["silent"],
        options: { approvalTimeoutMs: 50 },
        script: (fake) => fake.on("GET", path("tags"), tags(["baz"])).on("PUT", path("tags"), OK)
      }
    );
    expect(call.structured.data).toMatchObject({ outcome: "timed_out", verified: null });
    expect(call.structured.data.message).toBe("The approval request lapsed without an answer. Nothing was written.");
    expect(writesSent(call.server.fake)).toEqual([]);
    expect(call.audits).toMatchObject([{ outcome: "timed_out" }]);
  });

  it("modern approval answered after it lapsed: timed out, nothing written", async () => {
    const server = testServer(WRITE_ENV, undefined, { approvalTimeoutMs: 1000 });
    scriptTags(server.fake, ["baz"], ["baz", "winter"]);
    scriptSite(server.fake);
    // The human takes longer than the approval allows: the clock moves while the form is open.
    const { client, close } = await connect(server.factory, "modern", "http", (c) => {
      c.registerCapabilities({ elicitation: { form: {} } });
      c.setRequestHandler("elicitation/create", () => {
        server.clock.advance(1001);
        return Promise.resolve({ action: "accept", content: { approve: true } });
      });
    });
    try {
      const result = await client.callTool({
        name: "vrm_add_installation_tag",
        arguments: { idSite: SITE, tag: "winter" }
      });
      expect(structuredOf(result).data).toMatchObject({ outcome: "timed_out" });
      expect(writesSent(server.fake)).toEqual([]);
    } finally {
      await close();
    }
  });

  it("refuses a client that cannot ask the human, with an actionable error", async () => {
    for (const [era, transport] of [
      ["modern", "http"],
      ["legacy", "http"],
      ["legacy", "stdio"]
    ] as const) {
      const call = await tagCall({ era, transport, answers: ["incapable"] });
      const error = errorOf(call);
      expect(error).toMatchObject({
        code: "approval_required",
        message: "This change needs a human approval that could not be obtained",
        why: "this client cannot show an approval request (it did not declare MCP elicitation for this connection)",
        retryable: false
      });
      expect(error.hint).toMatch(/^Nothing was written\. Use an MCP client that supports elicitation/);
      expect(writesSent(call.server.fake)).toEqual([]);
      expect(call.audits).toMatchObject([{ outcome: "refused", approval: "elicitation" }]);
    }
  });

  it("legacy HTTP cannot carry an approval request even from a capable client", async () => {
    const call = await tagCall({ era: "legacy", transport: "http" });
    expect(errorOf(call).code).toBe("approval_required");
    expect(call.prompts).toEqual([]);
    expect(writesSent(call.server.fake)).toEqual([]);
  });

  it("VRM_WRITE_APPROVAL=host writes without asking and says who approved", async () => {
    const call = await callWriteOk(
      "vrm_add_installation_tag",
      { idSite: SITE, tag: "winter" },
      {
        env: { ...WRITE_ENV, VRM_WRITE_APPROVAL: "host" },
        answers: ["incapable"],
        script: (fake) =>
          fake.on("GET", path("tags"), tags(["baz"]), tags(["baz", "winter"])).on("PUT", path("tags"), OK)
      }
    );
    expect(call.structured.data).toMatchObject({ outcome: "applied", approval: "host", verified: true });
    expect(call.prompts).toEqual([]);
    expect(call.audits).toMatchObject([{ outcome: "applied", approval: "host" }]);
  });

  it("asks again with a fresh summary when the site changed between the question and the answer", async () => {
    const call = await callWriteOk(
      "vrm_update_site_settings",
      { idSite: SITE, name: "Barn" },
      {
        script: (fake) =>
          fake
            .on(
              "GET",
              "/users/22/installations",
              installation({ name: "Boat" }),
              installation({ name: "Boat" }),
              installation({ name: "Ship" }),
              installation({ name: "Ship" }),
              installation({ name: "Ship" }),
              installation({ name: "Ship" }),
              installation({ name: "Barn" })
            )
            .on("POST", path("settings"), OK)
      }
    );
    expect(call.prompts).toHaveLength(2);
    expect(call.prompts[0]?.message).toContain('- Name: "Boat" -> "Barn"');
    expect(call.prompts[1]?.message).toMatch(/^The site changed since you were asked\. Please review again\.\n/);
    expect(call.prompts[1]?.message).toContain('- Name: "Ship" -> "Barn"');
    expect(call.structured.data).toMatchObject({ outcome: "applied", verified: true });
    expect(writesSent(call.server.fake)).toHaveLength(1);
  });
});

describe("previews and refusals before anything is asked", () => {
  it("dry_run previews without asking or writing, and is not audited", async () => {
    const call = await callWriteOk(
      "vrm_add_installation_tag",
      { idSite: SITE, tag: "winter", dry_run: true },
      {
        script: (fake) => {
          scriptTags(fake, ["baz"], ["baz"]);
        }
      }
    );
    expect(call.structured.data).toMatchObject({
      outcome: "dry_run",
      approval: "none",
      verified: null,
      changes: [{ field: "tagged", before: false, after: true, actual: null }]
    });
    expect(call.structured.data.summary).toContain("- Has the tag: off -> on");
    expect(call.prompts).toEqual([]);
    expect(writesSent(call.server.fake)).toEqual([]);
    expect(call.audits).toEqual([]);
  });

  it("does not ask when VRM already has the value", async () => {
    const call = await callWriteOk(
      "vrm_add_installation_tag",
      { idSite: SITE, tag: "baz" },
      {
        script: (fake) => {
          scriptTags(fake, ["baz"], ["baz"]);
        }
      }
    );
    expect(call.structured.data).toMatchObject({ outcome: "no_change", changes: [] });
    expect(call.prompts).toEqual([]);
    expect(writesSent(call.server.fake)).toEqual([]);
  });

  it("refuses a site outside VRM_WRITE_SITES before reading anything", async () => {
    const call = await callWrite("vrm_set_favorite", { idSite: 999, favorite: true });
    expect(errorOf(call)).toMatchObject({
      code: "site_not_allowed",
      message: "This site is not in VRM_WRITE_SITES",
      why: "site 999 may be read but not changed by this server"
    });
    expect(call.server.fake.requests).toEqual([]);
    expect(call.prompts).toEqual([]);
  });

  it("refuses a dry run on a site outside VRM_WRITE_SITES too", async () => {
    const call = await callWrite("vrm_set_favorite", { idSite: 999, favorite: true, dry_run: true });
    expect(errorOf(call).code).toBe("site_not_allowed");
  });

  it("lists no write tool and rejects a call to one while VRM_WRITE is off", async () => {
    const server = testServer({ VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: "core,write" });
    const { client, close } = await connect(server.factory, "modern", "http");
    try {
      const { tools } = await client.listTools();
      expect(tools.some((tool) => tool.annotations?.readOnlyHint === false)).toBe(false);
      await expect(
        client.callTool({ name: "vrm_set_favorite", arguments: { idSite: SITE, favorite: true } })
      ).rejects.toThrow(/vrm_set_favorite/);
      expect(server.fake.requests).toEqual([]);
    } finally {
      await close();
    }
  });

  it("rejects text that is not clean before anything is read", async () => {
    const call = await callWrite("vrm_add_installation_tag", { idSite: SITE, tag: "evil\u202Etag" });
    expect(call.result.isError).toBe(true);
    expect(call.result.content[0]?.text).toMatch(/Input validation error/);
    expect(call.server.fake.requests).toEqual([]);
  });
});

describe("VRM failures during the write", () => {
  const failing = (reply: FakeReply) =>
    callWrite(
      "vrm_add_installation_tag",
      { idSite: SITE, tag: "winter" },
      {
        script: (fake) => {
          scriptTags(fake, ["baz"], ["baz"], "PUT", reply);
        }
      }
    );

  it("a 403 means VRM refused: nothing written, not retried", async () => {
    const call = await failing({ status: 403, json: { success: false, errors: "No rights" } });
    expect(errorOf(call)).toMatchObject({
      code: "forbidden",
      message: "VRM refused the change: The token lacks rights on this site (HTTP 403)",
      why: "No rights",
      httpStatus: 403,
      retryable: false,
      hint: "Changing this needs admin or full-control rights on the site. Nothing was written."
    });
    expect(writesSent(call.server.fake)).toHaveLength(1);
    expect(call.audits).toMatchObject([{ outcome: "failed", code: "forbidden", httpStatus: 403 }]);
  });

  it("a 429 is reported, never retried", async () => {
    const call = await failing({ status: 429, json: { success: false }, headers: { "retry-after": "5" } });
    expect(errorOf(call)).toMatchObject({ code: "rate_limited", retryable: false, retryAfterSeconds: 5 });
    expect(errorOf(call).hint).toMatch(/^Nothing was written\./);
    expect(writesSent(call.server.fake)).toHaveLength(1);
  });

  it.each([
    ["500", { status: 500, json: { success: false, errors: "boom" } }, "upstream_unavailable"],
    ["502 HTML", { status: 502, body: "<html>bad gateway</html>" }, "upstream_unavailable"],
    ["network", { networkError: "socket hang up" }, "network"]
  ] as const)("a %s leaves the outcome unknown: said so, never retried", async (_label, reply, code) => {
    const call = await failing(reply);
    const error = errorOf(call);
    expect(error.code).toBe(code);
    expect(error.message).toMatch(/^VRM did not confirm the change: /);
    expect(error.retryable).toBe(false);
    expect(error.hint).toBe(
      "The change may or may not have been applied; it was not retried. Check with vrm_get_installation_tags before asking again."
    );
    expect(writesSent(call.server.fake)).toHaveLength(1);
    expect(call.audits).toMatchObject([{ outcome: "failed", code }]);
  });

  it("a read-back that does not show the change is reported as unverified", async () => {
    const call = await callWriteOk(
      "vrm_add_installation_tag",
      { idSite: SITE, tag: "winter" },
      {
        script: (fake) => {
          scriptTags(fake, ["baz"], ["baz"]);
        }
      }
    );
    expect(call.structured.data).toMatchObject({
      outcome: "applied",
      verified: false,
      changes: [{ field: "tagged", before: false, after: true, actual: false }],
      message:
        "VRM accepted the change, but the read-back does not show it (unverified). Check with vrm_get_installation_tags; do not resend it blindly."
    });
    expect(call.audits).toMatchObject([{ outcome: "applied", verified: false }]);
  });

  it("a read-back that fails is reported as unverified", async () => {
    const call = await callWriteOk(
      "vrm_add_installation_tag",
      { idSite: SITE, tag: "winter" },
      {
        script: (fake) =>
          fake
            .on("GET", path("tags"), tags(["baz"]), tags(["baz"]), { status: 500, json: { success: false } })
            .on("PUT", path("tags"), OK)
      }
    );
    expect(call.structured.data).toMatchObject({ outcome: "applied", verified: false });
    expect(call.structured.data.message).toMatch(/^VRM accepted the change, but reading it back failed/);
    expect(call.server.logs.some((line) => line.includes("write read-back failed"))).toBe(true);
  });
});

describe("hourly write budget", () => {
  it("refuses the next write when VRM_WRITE_MAX_PER_HOUR is used up, until an hour has passed", async () => {
    const server = testServer({ ...WRITE_ENV, VRM_WRITE_MAX_PER_HOUR: "1" });
    server.fake.on("POST", path("favorite"), OK);
    const first = await callWriteOk("vrm_set_favorite", { idSite: SITE, favorite: true }, { server });
    expect(first.structured.data.outcome).toBe("applied");
    const preview = await callWriteOk("vrm_set_favorite", { idSite: SITE, favorite: false, dry_run: true }, { server });
    expect(preview.structured.data.outcome).toBe("dry_run");
    server.clock.advance(1000);
    const second = await callWrite("vrm_set_favorite", { idSite: SITE, favorite: false }, { server });
    expect(errorOf(second)).toMatchObject({
      code: "rate_limited",
      message: "The hourly write limit of this server is reached",
      why: "at most 1 writes per hour (VRM_WRITE_MAX_PER_HOUR)",
      retryAfterSeconds: 3599,
      vrmErrorCode: "write_budget",
      retryable: true
    });
    expect(writesSent(server.fake)).toHaveLength(1);
    server.clock.advance(3_599_000);
    const third = await callWriteOk("vrm_set_favorite", { idSite: SITE, favorite: false }, { server });
    expect(third.structured.data.outcome).toBe("applied");
    expect(writesSent(server.fake)).toHaveLength(2);
  });
});

describe("cache and audit", () => {
  it("drops cached reads of the site after a write, so the next read sees VRM again", async () => {
    const server = testServer({ ...WRITE_ENV, VRM_CACHE: "1" });
    scriptSite(server.fake);
    server.fake
      .on("GET", path("tags"), tags(["baz"]), tags(["baz"]), tags(["baz"]), tags(["baz", "winter"]))
      .on("PUT", path("tags"), OK);
    const prompts: Prompt[] = [];
    const { client, close } = await connect(server.factory, "modern", "http", human([APPROVE], prompts));
    try {
      const read = () => client.callTool({ name: "vrm_get_installation_tags", arguments: { idSite: SITE } });
      await read();
      await read();
      expect(server.fake.requestsTo(path("tags"))).toHaveLength(1);
      await client.callTool({ name: "vrm_add_installation_tag", arguments: { idSite: SITE, tag: "winter" } });
      const after = structuredOf(await read()) as { data: { tags: unknown } };
      expect(JSON.stringify(after.data)).toContain("winter");
    } finally {
      await close();
    }
  });

  it("writes one token-free audit line to stderr and to VRM_AUDIT_LOG", async () => {
    const file: string[] = [];
    const call = await callWriteOk(
      "vrm_add_installation_tag",
      { idSite: SITE, tag: "winter" },
      {
        options: { auditSink: (line) => file.push(line) },
        script: (fake) => {
          scriptTags(fake, ["baz"], ["baz", "winter"]);
        }
      }
    );
    expect(call.audits).toHaveLength(1);
    expect(file).toHaveLength(1);
    expect(JSON.parse(file[0] ?? "")).toEqual({
      ts: "2026-12-07T12:00:00.000Z",
      tool: "vrm_add_installation_tag",
      idSite: SITE,
      outcome: "applied",
      approval: "elicitation",
      changes: [{ field: "tagged", before: false, after: true }],
      verified: true
    });
    const line = call.server.logs.find((item) => item.includes("vrm write audit")) ?? "";
    expect(JSON.parse(line)).toMatchObject({ level: "warn", msg: "vrm write audit" });
    for (const text of [...call.server.logs, ...file]) expect(text).not.toContain(TEST_TOKEN);
    expect(auditsOf(call.server)).toEqual(call.audits);
  });
});
