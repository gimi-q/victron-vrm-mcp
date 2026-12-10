/**
 * Write tools for alarms (ADR-012): clear an active alarm, and create, update or delete an alarm
 * rule. Shapes follow the pinned spec (ClearAlarmCommand.yaml, AlarmsCommand.yaml): float rules use
 * AlarmEnabled / NotifyAfterSeconds, enum rules alarmEnabled / notifyAfterSeconds.
 */
import * as z from "zod";
import { SiteIdInput, unitFromFormat } from "../dto/vrm-fields.js";
import { isLocationAttribute } from "../dto/location.js";
import { finiteOrNull } from "../units.js";
import { VrmError } from "../vrm/errors.js";
import { getAlarmLog, getAlarmRules } from "../vrm/endpoints/alarms.js";
import { APPROVAL_NOTE, showValue } from "./gate.js";
import type { ToolConfig } from "../registry.js";
import type { AlarmLogPage, AlarmLogRecord, AlarmRule, AlarmRulesResponse } from "../vrm/endpoints/alarms.js";
import type { Values, WritePlan, WriteToolDef } from "./gate.js";

/** Active alarms come first in the log, so one page this large holds every active one in practice. */
export const ALARM_LOG_WINDOW = 1000;

const blank = (value: string | null | undefined): string | null =>
  value === null || value === undefined || value.trim() === "" ? null : value;

export function isActiveAlarm(record: AlarmLogRecord): boolean {
  if (record.isActive === null || record.isActive === undefined) return (record.cleared ?? null) === null;
  return record.isActive === true || record.isActive === 1;
}

const ClearAlarmInput = z.strictObject({
  idSite: SiteIdInput,
  idAlarm: z.int().positive().describe("From vrm_get_alarm_log")
});

const findAlarm = (page: AlarmLogPage, idAlarm: number) => page.records.find((record) => record.idAlarm === idAlarm);

export const clearAlarmTool: WriteToolDef<typeof ClearAlarmInput, AlarmLogPage> = {
  name: "vrm_clear_alarm",
  title: "Clear an active alarm",
  description: `Clear an active alarm so VRM marks it as cleared by the user. idAlarm comes from vrm_get_alarm_log. ${APPROVAL_NOTE}`,
  destructive: true,
  idempotent: true,
  risk: "normal",
  input: ClearAlarmInput,
  readTool: "vrm_get_alarm_log",
  fields: { active: { label: "Alarm active" } },
  read: (args, vrm, signal) => getAlarmLog(vrm, args.idSite, { page: 1, count: ALARM_LOG_WINDOW }, signal),
  observe: (args, page) => {
    const record = findAlarm(page, args.idAlarm);
    return { active: record !== undefined && isActiveAlarm(record) };
  },
  plan: (args, page) => {
    const record = findAlarm(page, args.idAlarm);
    if (record === undefined) {
      throw new VrmError("not_found", {
        what: "No such alarm on this site",
        why: `idAlarm ${args.idAlarm} is not among the site's latest ${ALARM_LOG_WINDOW} alarm log entries`,
        hint: "Nothing was written. Take idAlarm from vrm_get_alarm_log."
      });
    }
    const name = blank(record.description) ?? `alarm ${args.idAlarm}`;
    const device = blank(record.customName) ?? blank(record.device);
    return {
      action: `clear the alarm ${showValue(name)}${device === null ? "" : ` on ${showValue(device)}`}`,
      desired: { active: false },
      request: { route: "write.clearAlarm", body: { alarmId: args.idAlarm } }
    };
  }
};

// ---------------------------------------------------------------------------------------------
// Alarm rules
// ---------------------------------------------------------------------------------------------

const ATTRIBUTE = z.int().positive().describe("Data attribute id, from vrm_get_alarm_rules");
const INSTANCE = z.int().min(0).max(100_000).describe("Device instance, from vrm_get_alarm_rules");
const NOTIFY = z.int().min(0).max(86_400).describe("Delay before notifying, s (max 86400)");
const threshold = (what: string) => z.number().min(-1e9).max(1e9).optional().describe(`${what}, attribute unit`);
const hysteresis = z.number().min(0).max(1e9).optional().describe("Hysteresis, attribute unit");

const RULE_SETTINGS = {
  enabled: z.boolean().optional().describe("Notify when triggered"),
  lowAlarm: threshold("Low threshold"),
  lowAlarmHysteresis: hysteresis,
  highAlarm: threshold("High threshold"),
  highAlarmHysteresis: hysteresis,
  enumValues: z.array(z.int()).min(1).max(50).optional().describe("Enum attributes: values that trigger")
};

const CreateRuleInput = z.strictObject({
  idSite: SiteIdInput,
  idDataAttribute: ATTRIBUTE,
  instance: INSTANCE,
  notifyAfterSeconds: NOTIFY,
  ...RULE_SETTINGS
});
const UpdateRuleInput = z.strictObject({
  idSite: SiteIdInput,
  idDataAttribute: ATTRIBUTE,
  instance: INSTANCE,
  notifyAfterSeconds: NOTIFY.optional(),
  ...RULE_SETTINGS
});
const DeleteRuleInput = z.strictObject({ idSite: SiteIdInput, idDataAttribute: ATTRIBUTE, instance: INSTANCE });

type RuleKey = z.output<typeof DeleteRuleInput>;
type RuleSettings = Partial<z.output<typeof UpdateRuleInput>>;

export const RULE_FIELDS = {
  exists: { label: "Alarm rule exists" },
  enabled: { label: "Notifications" },
  notifyAfterSeconds: { label: "Notify after", unit: "s" },
  lowAlarm: { label: "Low threshold" },
  lowAlarmHysteresis: { label: "Low hysteresis" },
  highAlarm: { label: "High threshold" },
  highAlarmHysteresis: { label: "High hysteresis" },
  enumValues: { label: "Trigger values" }
} as const;

const THRESHOLDS = ["lowAlarm", "lowAlarmHysteresis", "highAlarm", "highAlarmHysteresis"] as const;

const findRule = (state: AlarmRulesResponse, key: RuleKey): AlarmRule | undefined =>
  state.alarms.find((rule) => rule.idDataAttribute === key.idDataAttribute && (rule.instance ?? 0) === key.instance);

const listText = (values: readonly (number | string)[]): string => values.map(String).join(",");

/** Enum trigger values must be integers (or integer text); anything else cannot be sent back safely. */
const isIntegerValue = (value: number | string): boolean =>
  typeof value === "number" ? Number.isInteger(value) : /^-?\d+$/.test(value);

export function observeRule(state: AlarmRulesResponse, key: RuleKey): Values {
  const rule = findRule(state, key);
  if (rule === undefined) {
    return Object.fromEntries(Object.keys(RULE_FIELDS).map((field) => [field, field === "exists" ? false : null]));
  }
  const enabled = finiteOrNull(rule.AlarmEnabled ?? rule.alarmEnabled);
  return {
    exists: true,
    enabled: enabled === null ? null : enabled !== 0,
    notifyAfterSeconds: finiteOrNull(rule.NotifyAfterSeconds ?? rule.notifyAfterSeconds),
    lowAlarm: finiteOrNull(rule.lowAlarm),
    lowAlarmHysteresis: finiteOrNull(rule.lowAlarmHysteresis),
    highAlarm: finiteOrNull(rule.highAlarm),
    highAlarmHysteresis: finiteOrNull(rule.highAlarmHysteresis),
    enumValues: rule.enumValues === null || rule.enumValues === undefined ? null : listText(rule.enumValues)
  };
}

/** The attribute and device a rule is on, named for the human, and whether it is an enum. */
function describeRule(state: AlarmRulesResponse, key: RuleKey) {
  const attribute = state.attributes.find((item) => item.idDataAttribute === key.idDataAttribute);
  const device =
    attribute?.idDeviceType === undefined || attribute.idDeviceType === null
      ? undefined
      : state.devices.find(
          (item) => item.idDeviceType === attribute.idDeviceType && (item.instance ?? null) === key.instance
        );
  const name = blank(attribute?.description) ?? blank(attribute?.code) ?? `attribute ${key.idDataAttribute}`;
  const unit = unitFromFormat(attribute?.formatWithUnit);
  const deviceName = blank(device?.customName) ?? blank(device?.deviceName);
  return {
    attribute,
    // The unit comes from VRM like the names: quoted and capped, so it cannot add summary lines.
    text: `${showValue(name)}${unit === null ? "" : ` (unit ${showValue(unit, undefined, UNIT_MAX)})`}${deviceName === null ? "" : ` of ${showValue(deviceName)}`}, instance ${key.instance}`
  };
}

const UNIT_MAX = 16;

function refuse(what: string, why: string, hint: string): VrmError {
  return new VrmError("bad_request", { what, why, hint: `Nothing was written. ${hint}` });
}

/** Rules on a position (GPS) attribute reveal the site's location, so they follow VRM_LOCATION_PRECISION. */
function guardLocation(state: AlarmRulesResponse, key: RuleKey, config: ToolConfig): void {
  const attribute = state.attributes.find((item) => item.idDataAttribute === key.idDataAttribute);
  const identified = blank(attribute?.code) !== null || blank(attribute?.description) !== null;
  const location =
    !identified || isLocationAttribute(attribute?.code, attribute?.formatWithUnit, attribute?.description);
  if (location && config.locationPrecision !== "exact") {
    throw refuse(
      "This alarm rule may be on a location attribute",
      "rules on GPS attributes reveal the site's position, and VRM_LOCATION_PRECISION is not exact",
      "Change it in the VRM portal, or ask the operator to set VRM_LOCATION_PRECISION=exact."
    );
  }
}

/** The values the rule will have, and checks that the settings fit the rule's kind. */
function ruleValues(current: Values, settings: RuleSettings, isEnum: boolean): Values {
  const thresholds = THRESHOLDS.filter((field) => settings[field] !== undefined);
  if (isEnum && thresholds.length > 0) {
    throw refuse(
      "Enum alarms have no thresholds",
      `${thresholds.join(", ")} given`,
      "Use enumValues for an enum attribute."
    );
  }
  if (!isEnum && settings.enumValues !== undefined) {
    throw refuse(
      "Numeric alarms have no enum values",
      "enumValues given",
      "Use lowAlarm and highAlarm for a numeric attribute."
    );
  }
  const next: Record<string, string | number | boolean | null> = { ...current, exists: true };
  if (settings.enabled !== undefined) next.enabled = settings.enabled;
  if (settings.notifyAfterSeconds !== undefined) next.notifyAfterSeconds = settings.notifyAfterSeconds;
  for (const field of THRESHOLDS) if (settings[field] !== undefined) next[field] = settings[field];
  if (settings.enumValues !== undefined) next.enumValues = listText(settings.enumValues);
  if (isEnum && next.enumValues === null) {
    throw refuse(
      "An enum alarm needs enumValues",
      "no trigger values given",
      "Pass the enum values that should trigger it."
    );
  }
  const unknown = (["enabled", "notifyAfterSeconds"] as const).filter((field) => next[field] === null);
  if (unknown.length > 0) {
    throw refuse(
      "VRM did not say how this rule is set",
      `${unknown.join(", ")} missing from the current rule, and every update must send ${unknown.length > 1 ? "them" : "it"}`,
      `Pass ${unknown.join(" and ")} explicitly.`
    );
  }
  if (!isEnum && next.lowAlarm === null && next.highAlarm === null) {
    throw refuse(
      "A numeric alarm needs a threshold",
      "neither lowAlarm nor highAlarm is set",
      "Pass lowAlarm, highAlarm or both."
    );
  }
  return next;
}

/**
 * The request body in the casing VRM expects for the rule's kind (spec: AlarmsCommand.yaml).
 * Every field comes from `values`, which ruleValues checked, so nothing is invented; enum values
 * not being changed are sent back exactly as VRM returned them.
 */
export function ruleBody(
  key: RuleKey,
  values: Values,
  isEnum: boolean,
  enumValues: readonly (number | string)[]
): Record<string, unknown> {
  const enabled = values.enabled === true ? 1 : 0;
  if (isEnum) {
    return {
      idDataAttribute: key.idDataAttribute,
      instance: key.instance,
      alarmEnabled: enabled,
      notifyAfterSeconds: values.notifyAfterSeconds,
      enumValues
    };
  }
  return {
    idDataAttribute: key.idDataAttribute,
    instance: key.instance,
    AlarmEnabled: enabled,
    NotifyAfterSeconds: values.notifyAfterSeconds,
    ...Object.fromEntries(THRESHOLDS.filter((field) => values[field] !== null).map((field) => [field, values[field]]))
  };
}

function rulePlan(
  verb: "create" | "update",
  args: RuleSettings & RuleKey,
  state: AlarmRulesResponse,
  current: Values,
  config: ToolConfig
): WritePlan {
  const key = { idSite: args.idSite, idDataAttribute: args.idDataAttribute, instance: args.instance };
  if (verb === "create" && current.exists === true) {
    throw refuse(
      "This alarm rule already exists",
      `attribute ${key.idDataAttribute}, instance ${key.instance}`,
      "Use vrm_update_alarm_rule."
    );
  }
  if (verb === "update" && current.exists !== true) {
    throw new VrmError("not_found", {
      what: "No alarm rule for this attribute and instance",
      why: `attribute ${key.idDataAttribute}, instance ${key.instance}`,
      hint: "Nothing was written. Use vrm_create_alarm_rule, or check vrm_get_alarm_rules."
    });
  }
  guardLocation(state, key, config);
  const { attribute, text } = describeRule(state, key);
  if (verb === "create" && attribute === undefined) {
    throw refuse(
      "This attribute cannot carry an alarm on this site",
      `VRM does not list attribute ${key.idDataAttribute} for alarms here`,
      "Pick an attribute from vrm_get_alarm_rules."
    );
  }
  const isEnum = verb === "update" ? current.enumValues !== null : attribute?.dataType === "enum";
  const kept = findRule(state, key)?.enumValues ?? [];
  if (!kept.every(isIntegerValue)) {
    throw refuse(
      "This rule's enum values are not numbers",
      `VRM returned ${JSON.stringify(kept).slice(0, 60)}`,
      "Change this rule in the VRM portal."
    );
  }
  const settings: RuleSettings = verb === "create" ? { enabled: true, ...args } : args;
  const desired = ruleValues(current, settings, isEnum);
  const enumValues = settings.enumValues ?? kept;
  return {
    action: `${verb} the alarm rule on ${text}`,
    desired,
    request:
      verb === "create"
        ? { route: "write.alarmRuleAdd", body: ruleBody(key, desired, isEnum, enumValues) }
        : { route: "write.alarmRuleEdit", body: ruleBody(key, desired, isEnum, enumValues) }
  };
}

const readRules = (
  args: { readonly idSite: number },
  vrm: Parameters<typeof getAlarmRules>[0],
  signal: AbortSignal | undefined
) => getAlarmRules(vrm, args.idSite, signal);

const RULE_LIMITS = "notifyAfterSeconds in s (max 86400); thresholds in the attribute's unit.";

export const createAlarmRuleTool: WriteToolDef<typeof CreateRuleInput, AlarmRulesResponse> = {
  name: "vrm_create_alarm_rule",
  title: "Create an alarm rule",
  description: `Create an alarm rule on a site's data attribute and device instance: low/high thresholds for numeric attributes, or enumValues for enum ones. ${RULE_LIMITS} Needs admin rights. ${APPROVAL_NOTE}`,
  destructive: false,
  idempotent: false,
  risk: "normal",
  input: CreateRuleInput,
  readTool: "vrm_get_alarm_rules",
  fields: RULE_FIELDS,
  read: readRules,
  observe: (args, state) => observeRule(state, args),
  plan: (args, state, current, config) => rulePlan("create", args, state, current, config)
};

export const updateAlarmRuleTool: WriteToolDef<typeof UpdateRuleInput, AlarmRulesResponse> = {
  name: "vrm_update_alarm_rule",
  title: "Update an alarm rule",
  description: `Update an existing alarm rule; fields left out keep their value. ${RULE_LIMITS} Needs admin rights. ${APPROVAL_NOTE}`,
  destructive: true,
  idempotent: true,
  risk: "normal",
  input: UpdateRuleInput,
  readTool: "vrm_get_alarm_rules",
  fields: RULE_FIELDS,
  read: readRules,
  observe: (args, state) => observeRule(state, args),
  plan: (args, state, current, config) => rulePlan("update", args, state, current, config)
};

export const deleteAlarmRuleTool: WriteToolDef<typeof DeleteRuleInput, AlarmRulesResponse> = {
  name: "vrm_delete_alarm_rule",
  title: "Delete an alarm rule",
  description: `Delete an alarm rule from a site's data attribute and device instance (ids from vrm_get_alarm_rules), so it no longer notifies anyone. Needs admin rights. ${APPROVAL_NOTE}`,
  destructive: true,
  idempotent: true,
  risk: "normal",
  input: DeleteRuleInput,
  readTool: "vrm_get_alarm_rules",
  fields: RULE_FIELDS,
  read: readRules,
  observe: (args, state) => ({ exists: observeRule(state, args).exists as boolean }),
  plan: (args, state, current, config) => {
    if (current.exists !== true) {
      throw new VrmError("not_found", {
        what: "No alarm rule for this attribute and instance",
        why: `attribute ${args.idDataAttribute}, instance ${args.instance}`,
        hint: "Nothing was written. Check vrm_get_alarm_rules."
      });
    }
    guardLocation(state, args, config);
    return {
      action: `delete the alarm rule on ${describeRule(state, args).text}`,
      desired: { exists: false },
      request: {
        route: "write.alarmRuleDelete",
        body: { idDataAttribute: args.idDataAttribute, instance: args.instance }
      }
    };
  }
};
