import { describe, expect, it } from "vitest";
import { loadFixture } from "../../test/support/fixtures.js";
import { VrmError } from "../vrm/errors.js";
import {
  ALARM_LOG_WINDOW,
  RULE_FIELDS,
  clearAlarmTool,
  createAlarmRuleTool,
  deleteAlarmRuleTool,
  isActiveAlarm,
  observeRule,
  ruleBody,
  updateAlarmRuleTool
} from "./alarms.js";
import type { ToolConfig } from "../registry.js";
import type { AlarmLogPage, AlarmLogRecord, AlarmRulesResponse } from "../vrm/endpoints/alarms.js";

const NONE: ToolConfig = { maxOutputBytes: 100_000, exposePii: false, locationPrecision: "none" };
const EXACT: ToolConfig = { ...NONE, locationPrecision: "exact" };
const RAW = loadFixture("alarms", "rules").body as Record<string, any>;
const RULES: AlarmRulesResponse = {
  ...RAW,
  devices: RAW.devices,
  users: RAW.users,
  attributes: RAW.attributes
} as never;
const FLOAT = RULES.alarms[0]!;
const ENUM = RULES.alarms[1]!;
const rules = (patch: Partial<AlarmRulesResponse>): AlarmRulesResponse => ({ ...RULES, ...patch });

function refusal(run: () => unknown): VrmError {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(VrmError);
    return error as VrmError;
  }
  return expect.unreachable("expected a refusal");
}

const record = (patch: Partial<AlarmLogRecord>): AlarmLogRecord => ({ idAlarm: 1, started: 1, ...patch });

describe("isActiveAlarm", () => {
  it.each([
    [{ isActive: 1 }, true],
    [{ isActive: true }, true],
    [{ isActive: 0, cleared: null }, false],
    [{ isActive: false }, false],
    [{ isActive: 2 }, false],
    [{ cleared: null }, true],
    [{}, true],
    [{ isActive: null, cleared: 5 }, false]
  ] as const)("%j is active: %s", (patch, active) => {
    expect(isActiveAlarm(record(patch))).toBe(active);
  });
});

describe("vrm_clear_alarm", () => {
  const page = (records: AlarmLogRecord[]): AlarmLogPage => ({ records, total: null });
  const args = { idSite: 1, idAlarm: 9 };

  it("reads the active alarms first page in one large window", () => {
    expect(ALARM_LOG_WINDOW).toBe(1000);
  });

  it("observes whether the alarm is active; a missing alarm is not", () => {
    expect(clearAlarmTool.observe(args, page([record({ idAlarm: 9, isActive: 1 })]))).toEqual({ active: true });
    expect(clearAlarmTool.observe(args, page([record({ idAlarm: 8, isActive: 1 })]))).toEqual({ active: false });
  });

  it("names the alarm and its device, with fallbacks", () => {
    const plan = (patch: Partial<AlarmLogRecord>) =>
      clearAlarmTool.plan(args, page([record({ idAlarm: 9, ...patch })]), { active: true }, NONE);
    expect(plan({ description: "Low SoC", customName: "House", device: "BMV" })).toEqual({
      action: 'clear the alarm "Low SoC" on "House"',
      desired: { active: false },
      request: { route: "write.clearAlarm", body: { alarmId: 9 } }
    });
    expect(plan({ description: " ", customName: "", device: "BMV" }).action).toBe('clear the alarm "alarm 9" on "BMV"');
    expect(plan({ description: null }).action).toBe('clear the alarm "alarm 9"');
  });

  it("refuses an alarm that is not in the log", () => {
    const error = refusal(() => clearAlarmTool.plan(args, page([]), { active: false }, NONE));
    expect(error).toMatchObject({
      code: "not_found",
      what: "No such alarm on this site",
      why: "idAlarm 9 is not among the site's latest 1000 alarm log entries",
      hint: "Nothing was written. Take idAlarm from vrm_get_alarm_log."
    });
  });
});

describe("observeRule", () => {
  it("reads float rules in PascalCase and enum rules in camelCase", () => {
    expect(observeRule(RULES, { idSite: 1, idDataAttribute: 630, instance: 0 })).toEqual({
      exists: true,
      enabled: true,
      notifyAfterSeconds: 60,
      lowAlarm: 0,
      lowAlarmHysteresis: 0.2,
      highAlarm: 2,
      highAlarmHysteresis: 2,
      enumValues: null
    });
    expect(observeRule(RULES, { idSite: 1, idDataAttribute: 185, instance: 0 })).toMatchObject({
      exists: true,
      enabled: true,
      notifyAfterSeconds: 3600,
      enumValues: "0"
    });
  });

  it("accepts numbers sent as text, a disabled flag and a missing instance as 0", () => {
    const state = rules({
      alarms: [{ idDataAttribute: 7, AlarmEnabled: "0", NotifyAfterSeconds: "30", highAlarm: "1.5", lowAlarm: "" }]
    });
    expect(observeRule(state, { idSite: 1, idDataAttribute: 7, instance: 0 })).toMatchObject({
      enabled: false,
      notifyAfterSeconds: 30,
      highAlarm: 1.5,
      lowAlarm: null
    });
    expect(
      observeRule(rules({ alarms: [{ idDataAttribute: 7, instance: 0 }] }), {
        idSite: 1,
        idDataAttribute: 7,
        instance: 0
      })
    ).toMatchObject({
      exists: true,
      enabled: null
    });
  });

  it("reports a missing rule as not existing, with every field null", () => {
    expect(observeRule(RULES, { idSite: 1, idDataAttribute: 630, instance: 3 })).toEqual(
      Object.fromEntries(Object.keys(RULE_FIELDS).map((field) => [field, field === "exists" ? false : null]))
    );
  });
});

describe("ruleBody", () => {
  const key = { idSite: 1, idDataAttribute: 5, instance: 2 };

  it("writes float rules in PascalCase with only the set thresholds, inventing nothing", () => {
    expect(
      ruleBody(
        key,
        {
          enabled: false,
          notifyAfterSeconds: 30,
          lowAlarm: 1,
          lowAlarmHysteresis: null,
          highAlarm: null,
          highAlarmHysteresis: 0
        },
        false,
        []
      )
    ).toEqual({
      idDataAttribute: 5,
      instance: 2,
      AlarmEnabled: 0,
      NotifyAfterSeconds: 30,
      lowAlarm: 1,
      highAlarmHysteresis: 0
    });
  });

  it("writes enum rules in camelCase with the enum values exactly as given", () => {
    expect(ruleBody(key, { enabled: true, notifyAfterSeconds: 9, enumValues: "1,4" }, true, ["1", 4])).toEqual({
      idDataAttribute: 5,
      instance: 2,
      alarmEnabled: 1,
      notifyAfterSeconds: 9,
      enumValues: ["1", 4]
    });
  });
});

describe("review findings (rule bodies)", () => {
  const update = (rule: Record<string, unknown>, args: Record<string, unknown>) => {
    const state = rules({ alarms: [rule as AlarmRulesResponse["alarms"][number]] });
    const full = { idSite: 1, idDataAttribute: 630, instance: 0, ...args } as never;
    return updateAlarmRuleTool.plan(full, state, observeRule(state, full), EXACT);
  };
  const bare = { idDataAttribute: 630, instance: 0, highAlarm: 2 };

  it("refuses to send an enabled flag or delay that VRM did not return and the caller did not give", () => {
    expect(refusal(() => update(bare, { highAlarm: 3 }))).toMatchObject({
      what: "VRM did not say how this rule is set",
      why: "enabled, notifyAfterSeconds missing from the current rule, and every update must send them",
      hint: "Nothing was written. Pass enabled and notifyAfterSeconds explicitly."
    });
    expect(refusal(() => update({ ...bare, AlarmEnabled: 1 }, { highAlarm: 3 })).why).toBe(
      "notifyAfterSeconds missing from the current rule, and every update must send it"
    );
  });

  it("puts every value it sends in the plan, so the human sees it", () => {
    const plan = update(bare, { highAlarm: 3, enabled: true, notifyAfterSeconds: 60 });
    expect(plan.request.body).toEqual({
      idDataAttribute: 630,
      instance: 0,
      AlarmEnabled: 1,
      NotifyAfterSeconds: 60,
      highAlarm: 3
    });
    expect(plan.desired).toMatchObject({ enabled: true, notifyAfterSeconds: 60, highAlarm: 3 });
  });

  it("sends enum values back exactly as VRM returned them when they are not changed", () => {
    const rule = { idDataAttribute: 185, instance: 0, alarmEnabled: 1, notifyAfterSeconds: 60, enumValues: ["0", "4"] };
    const plan = update(rule, { idDataAttribute: 185, notifyAfterSeconds: 120 });
    expect(plan.request.body).toMatchObject({ enumValues: ["0", "4"], notifyAfterSeconds: 120 });
    expect(update(rule, { idDataAttribute: 185, enumValues: [1] }).request.body).toMatchObject({ enumValues: [1] });
  });

  it("refuses a rule whose enum values are not integers, instead of sending them as null", () => {
    const rule = {
      idDataAttribute: 185,
      instance: 0,
      alarmEnabled: 1,
      notifyAfterSeconds: 60,
      enumValues: ["Off", "On"]
    };
    expect(refusal(() => update(rule, { idDataAttribute: 185, notifyAfterSeconds: 120 }))).toMatchObject({
      what: "This rule's enum values are not numbers",
      why: 'VRM returned ["Off","On"]'
    });
    expect(refusal(() => update({ ...rule, enumValues: [1.5] }, { idDataAttribute: 185, enumValues: [1] })).what).toBe(
      "This rule's enum values are not numbers"
    );
    expect(
      update({ ...rule, enumValues: [-1, "-2"] }, { idDataAttribute: 185, notifyAfterSeconds: 1 }).request.body
    ).toMatchObject({
      enumValues: [-1, "-2"]
    });
  });

  it("quotes a VRM unit, so a line break in it cannot add lines to the approval text", () => {
    const state = rules({
      alarms: [],
      attributes: [{ idDataAttribute: 60, code: "v", description: "Volt", formatWithUnit: "%.1F V\n- Fake: off -> on" }]
    });
    const args = { idSite: 1, idDataAttribute: 60, instance: 0, notifyAfterSeconds: 60, highAlarm: 1 } as never;
    const { action } = createAlarmRuleTool.plan(args, state, observeRule(state, args), NONE);
    expect(action).not.toContain("\n");
    expect(action).toBe('create the alarm rule on "Volt" (unit "V\\n- Fake: off -\u2026"), instance 0');
  });
});

describe("vrm_create_alarm_rule", () => {
  const create = (args: Record<string, unknown>, state = rules({ alarms: [] }), config = NONE) => {
    const full = { idSite: 1, idDataAttribute: 630, instance: 0, notifyAfterSeconds: 60, ...args };
    return createAlarmRuleTool.plan(full, state, observeRule(state, full), config);
  };

  it("creates an enabled float rule and names it", () => {
    const plan = create({ highAlarm: 15 });
    expect(plan.action).toBe('create the alarm rule on "Battery voltage" (unit "V") of "Gateway", instance 0');
    expect(plan.desired).toMatchObject({
      exists: true,
      enabled: true,
      notifyAfterSeconds: 60,
      highAlarm: 15,
      lowAlarm: null
    });
    expect(plan.request).toEqual({
      route: "write.alarmRuleAdd",
      body: { idDataAttribute: 630, instance: 0, AlarmEnabled: 1, NotifyAfterSeconds: 60, highAlarm: 15 }
    });
  });

  it("creates a disabled enum rule", () => {
    const plan = create({ idDataAttribute: 185, enumValues: [3], enabled: false });
    expect(plan.action).toBe('create the alarm rule on "Off reason" of "Roof MPPT", instance 0');
    expect(plan.request.body).toEqual({
      idDataAttribute: 185,
      instance: 0,
      alarmEnabled: 0,
      notifyAfterSeconds: 60,
      enumValues: [3]
    });
  });

  it.each([
    [{ highAlarm: 1 }, rules({}), "This alarm rule already exists", "Use vrm_update_alarm_rule."],
    [
      { idDataAttribute: 999, highAlarm: 1 },
      rules({ alarms: [] }),
      "This alarm rule may be on a location attribute",
      undefined
    ],
    [
      { idDataAttribute: 185, highAlarm: 1 },
      rules({ alarms: [] }),
      "Enum alarms have no thresholds",
      "Use enumValues for an enum attribute."
    ],
    [
      { enumValues: [1] },
      rules({ alarms: [] }),
      "Numeric alarms have no enum values",
      "Use lowAlarm and highAlarm for a numeric attribute."
    ],
    [
      { idDataAttribute: 185 },
      rules({ alarms: [] }),
      "An enum alarm needs enumValues",
      "Pass the enum values that should trigger it."
    ],
    [{}, rules({ alarms: [] }), "A numeric alarm needs a threshold", "Pass lowAlarm, highAlarm or both."]
  ] as const)("refuses %j", (args, state, what, hint) => {
    const error = refusal(() => create(args, state));
    expect(error.code).toBe("bad_request");
    expect(error.what).toBe(what);
    if (hint !== undefined) expect(error.hint).toBe(`Nothing was written. ${hint}`);
  });

  it("refuses an attribute VRM does not list, once location is allowed", () => {
    const error = refusal(() => create({ idDataAttribute: 999, highAlarm: 1 }, rules({ alarms: [] }), EXACT));
    expect(error).toMatchObject({
      what: "This attribute cannot carry an alarm on this site",
      why: "VRM does not list attribute 999 for alarms here",
      hint: "Nothing was written. Pick an attribute from vrm_get_alarm_rules."
    });
  });

  it("refuses rules on location attributes below exact precision, and allows them at exact", () => {
    const gps = rules({
      alarms: [],
      attributes: [
        {
          idDataAttribute: 50,
          code: "lat",
          description: "Latitude",
          formatWithUnit: "%.5F LAT",
          dataType: "float",
          idDeviceType: 9
        }
      ]
    });
    const error = refusal(() => create({ idDataAttribute: 50, highAlarm: 1 }, gps));
    expect(error).toMatchObject({
      what: "This alarm rule may be on a location attribute",
      why: "rules on GPS attributes reveal the site's position, and VRM_LOCATION_PRECISION is not exact",
      hint: "Nothing was written. Change it in the VRM portal, or ask the operator to set VRM_LOCATION_PRECISION=exact."
    });
    expect(create({ idDataAttribute: 50, highAlarm: 1 }, gps, EXACT).action).toBe(
      'create the alarm rule on "Latitude" (unit "LAT"), instance 0'
    );
    const labelOnly = rules({
      alarms: [],
      attributes: [{ idDataAttribute: 51, code: " ", description: "Speed", idDeviceType: null }]
    });
    expect(create({ idDataAttribute: 51, highAlarm: 1 }, labelOnly).action).toBe(
      'create the alarm rule on "Speed", instance 0'
    );
    const noInstance = rules({
      alarms: [],
      devices: [{ idDeviceType: 7, deviceName: "Meter" }],
      attributes: [{ idDataAttribute: 53, code: "P", description: "Power", idDeviceType: 7 }]
    });
    expect(create({ idDataAttribute: 53, highAlarm: 1 }, noInstance).action).toBe(
      'create the alarm rule on "Power", instance 0'
    );
    const codeOnly = rules({ alarms: [], attributes: [{ idDataAttribute: 52, code: "Vx", description: null }] });
    expect(create({ idDataAttribute: 52, highAlarm: 1 }, codeOnly).action).toBe(
      'create the alarm rule on "Vx", instance 0'
    );
  });
});

describe("vrm_update_alarm_rule", () => {
  const update = (args: Record<string, unknown>, state = RULES) => {
    const key = { idSite: 1, idDataAttribute: 630, instance: 0, ...args } as never;
    return updateAlarmRuleTool.plan(key, state, observeRule(state, key), EXACT);
  };

  it("keeps the fields left out and sends the whole rule", () => {
    const plan = update({ highAlarm: 3, enabled: false, notifyAfterSeconds: 5, lowAlarmHysteresis: 0.1 });
    expect(plan.desired).toMatchObject({
      enabled: false,
      notifyAfterSeconds: 5,
      lowAlarm: 0,
      lowAlarmHysteresis: 0.1,
      highAlarm: 3
    });
    expect(plan.request).toEqual({
      route: "write.alarmRuleEdit",
      body: {
        idDataAttribute: 630,
        instance: 0,
        AlarmEnabled: 0,
        NotifyAfterSeconds: 5,
        lowAlarm: 0,
        lowAlarmHysteresis: 0.1,
        highAlarm: 3,
        highAlarmHysteresis: 2
      }
    });
    expect(plan.action).toBe('update the alarm rule on "Battery voltage" (unit "V") of "Gateway", instance 0');
  });

  it("treats a rule with enum values as an enum rule, even if VRM does not list its attribute", () => {
    const state = rules({ alarms: [{ ...ENUM, idDataAttribute: 444 }], attributes: [] });
    const key = { idSite: 1, idDataAttribute: 444, instance: 0, enumValues: [1, 2] } as never;
    const plan = updateAlarmRuleTool.plan(key, state, observeRule(state, key), EXACT);
    expect(plan.request).toEqual({
      route: "write.alarmRuleEdit",
      body: { idDataAttribute: 444, instance: 0, alarmEnabled: 1, notifyAfterSeconds: 3600, enumValues: [1, 2] }
    });
    expect(plan.action).toBe('update the alarm rule on "attribute 444", instance 0');
  });

  it("refuses a rule that does not exist", () => {
    expect(refusal(() => update({ instance: 9 }))).toMatchObject({
      code: "not_found",
      what: "No alarm rule for this attribute and instance",
      why: "attribute 630, instance 9",
      hint: "Nothing was written. Use vrm_create_alarm_rule, or check vrm_get_alarm_rules."
    });
  });

  it("refuses thresholds on an enum rule", () => {
    expect(refusal(() => update({ idDataAttribute: 185, lowAlarm: 1 })).what).toBe("Enum alarms have no thresholds");
  });
});

describe("vrm_delete_alarm_rule", () => {
  const remove = (key: { idDataAttribute: number; instance: number }, config = NONE, state = RULES) => {
    const args = { idSite: 1, ...key };
    return deleteAlarmRuleTool.plan(args, state, deleteAlarmRuleTool.observe(args, state), config);
  };

  it("only observes whether the rule exists", () => {
    expect(deleteAlarmRuleTool.observe({ idSite: 1, idDataAttribute: 630, instance: 0 }, RULES)).toEqual({
      exists: true
    });
  });

  it("deletes by attribute and instance", () => {
    expect(remove({ idDataAttribute: 630, instance: 0 })).toEqual({
      action: 'delete the alarm rule on "Battery voltage" (unit "V") of "Gateway", instance 0',
      desired: { exists: false },
      request: { route: "write.alarmRuleDelete", body: { idDataAttribute: 630, instance: 0 } }
    });
  });

  it("refuses a missing rule, and a location rule below exact precision", () => {
    expect(refusal(() => remove({ idDataAttribute: 630, instance: 4 }))).toMatchObject({
      code: "not_found",
      hint: "Nothing was written. Check vrm_get_alarm_rules."
    });
    const unlisted = rules({ alarms: [{ ...FLOAT, idDataAttribute: 444 }], attributes: [] });
    expect(refusal(() => remove({ idDataAttribute: 444, instance: 0 }, NONE, unlisted)).what).toBe(
      "This alarm rule may be on a location attribute"
    );
    expect(remove({ idDataAttribute: 444, instance: 0 }, EXACT, unlisted).request.route).toBe("write.alarmRuleDelete");
  });
});

describe("definitions", () => {
  it("describe what they change and name the read tool to check it with", () => {
    expect(clearAlarmTool).toMatchObject({
      destructive: true,
      idempotent: true,
      risk: "normal",
      readTool: "vrm_get_alarm_log"
    });
    expect(createAlarmRuleTool).toMatchObject({
      destructive: false,
      idempotent: false,
      readTool: "vrm_get_alarm_rules"
    });
    expect(updateAlarmRuleTool).toMatchObject({ destructive: true, idempotent: true, readTool: "vrm_get_alarm_rules" });
    expect(deleteAlarmRuleTool).toMatchObject({ destructive: true, idempotent: true, readTool: "vrm_get_alarm_rules" });
    expect(createAlarmRuleTool.fields).toBe(RULE_FIELDS);
  });
});
