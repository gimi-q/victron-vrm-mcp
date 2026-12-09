/**
 * Alarms domain DTOs: the alarm/fault history (alarm-log) and the configured alarm rules.
 *
 * Alarm log: VRM orders active events first, then cleared ones, each newest first. The DTO keeps
 * that order explicitly (a stable sort on the same keys), so a page is ordered the same way even
 * if VRM's ordering drifts. durationS of an active event runs to `now`.
 *
 * Runtime-agnostic: no Node imports.
 */
import * as z from "zod";
import { isPlausibleEpochMs, toEpochMs, localIsoOrNull } from "../time.js";
import { finiteOrNull } from "../units.js";
import { cityRound, locationAction, locationAttributeKind } from "./location.js";
import { LocalTimeDto, PagingDto, paging, unitFromFormat } from "./vrm-fields.js";
import type { LocationPrecision } from "./location.js";
import type { AlarmLogPage, AlarmLogRecord, AlarmRulesResponse } from "../vrm/endpoints/alarms.js";

const blankToNull = (value: string | null | undefined): string | null =>
  value === null || value === undefined || value.trim() === "" ? null : value;

export const AlarmEventDto = z.object({
  idAlarm: z.int(),
  description: z.string().nullable(),
  device: z.string().nullable(),
  deviceName: z.string().nullable().describe("Custom name"),
  instance: z.int().nullable(),
  type: z.string().nullable(),
  value: z.string().nullable().describe("Triggering enum value"),
  idDataAttribute: z.int().nullable(),
  active: z.boolean(),
  started: LocalTimeDto,
  cleared: LocalTimeDto,
  durationS: z.int().nullable().describe("To cleared, or to now if active")
});
export type AlarmEventDto = z.infer<typeof AlarmEventDto>;

export const AlarmLogDto = z.object({
  idSite: z.int(),
  timeZone: z.string(),
  activeCount: z.int(),
  events: z.array(AlarmEventDto),
  paging: PagingDto
});
export type AlarmLogDto = z.infer<typeof AlarmLogDto>;

function isActive(record: AlarmLogRecord): boolean {
  if (record.isActive === null || record.isActive === undefined) return (record.cleared ?? null) === null;
  return record.isActive === true || record.isActive === 1;
}

export function toAlarmEventDto(record: AlarmLogRecord, timeZone: string, nowMs: number): AlarmEventDto {
  const active = isActive(record);
  const started = localIsoOrNull(record.started, timeZone);
  const cleared = localIsoOrNull(record.cleared, timeZone);
  // NaN stands for "unknown": every comparison with it is false, so durationS becomes null.
  const startedMs = started === null ? Number.NaN : toEpochMs(record.started);
  const endMs = cleared === null ? (active ? nowMs : Number.NaN) : toEpochMs(record.cleared as number);
  return {
    idAlarm: record.idAlarm,
    description: blankToNull(record.description),
    device: blankToNull(record.device),
    deviceName: blankToNull(record.customName),
    instance: record.instance ?? null,
    type: record.type === null || record.type === undefined ? null : String(record.type),
    value: blankToNull(record.nameEnum),
    idDataAttribute: record.idDataAttribute ?? null,
    active,
    started,
    cleared,
    durationS: endMs >= startedMs ? Math.round((endMs - startedMs) / 1000) : null
  };
}

/** Sort key of an event's start: epoch ms, or -Infinity when unknown (sorts last). */
function startKey(record: AlarmLogRecord): number {
  const ms = toEpochMs(record.started);
  return isPlausibleEpochMs(ms) ? ms : Number.NEGATIVE_INFINITY;
}

/** Active first, then newest first; ties keep VRM's order (Array.prototype.sort is stable). */
function byActiveThenNewest(a: AlarmLogRecord, b: AlarmLogRecord): number {
  const activeA = isActive(a);
  if (activeA !== isActive(b)) return activeA ? -1 : 1;
  const [keyA, keyB] = [startKey(a), startKey(b)];
  return keyA === keyB ? 0 : keyB > keyA ? 1 : -1;
}

export interface AlarmLogOptions {
  readonly idSite: number;
  readonly page: number;
  readonly count: number;
  readonly timeZone: string;
  readonly nowMs: number;
}

export function toAlarmLogDto(raw: AlarmLogPage, options: AlarmLogOptions): AlarmLogDto {
  const events = raw.records
    .toSorted(byActiveThenNewest)
    .map((record) => toAlarmEventDto(record, options.timeZone, options.nowMs));
  return {
    idSite: options.idSite,
    timeZone: options.timeZone,
    activeCount: events.filter((event) => event.active).length,
    events,
    paging: paging(options.page, options.count, events.length, raw.total)
  };
}

// ---------------------------------------------------------------------------------------------
// Configured alarm rules
// ---------------------------------------------------------------------------------------------

export const AlarmRuleDto = z.object({
  idDataAttribute: z.int(),
  code: z.string().nullable(),
  description: z.string().nullable(),
  unit: z.string().nullable(),
  device: z.string().nullable(),
  instance: z.int().nullable(),
  enabled: z.boolean(),
  notifyAfterS: z.number().nullable(),
  lowAlarm: z.number().nullable(),
  lowAlarmHysteresis: z.number().nullable(),
  highAlarm: z.number().nullable(),
  highAlarmHysteresis: z.number().nullable(),
  enumValues: z.array(z.number()).nullable().describe("Enum rules only")
});
export type AlarmRuleDto = z.infer<typeof AlarmRuleDto>;

export const AlarmRulesDto = z.object({
  idSite: z.int(),
  rules: z.array(AlarmRuleDto),
  notifiedUserCount: z.int(),
  locationWithheld: z.int().describe("Rules hidden by VRM_LOCATION_PRECISION: GPS or unidentified attributes")
});
export type AlarmRulesDto = z.infer<typeof AlarmRulesDto>;

const flag = (...values: (number | string | null | undefined)[]): boolean =>
  values.some((value) => finiteOrNull(value) === 1);

/**
 * A threshold on a GPS attribute is a position: below exact it is rounded (city) or hidden
 * (none), like any other coordinate (ADR-005). Returns null when the thresholds are hidden.
 */
export function applyRuleLocation(
  rule: AlarmRuleDto,
  kind: ReturnType<typeof locationAttributeKind>,
  precision: LocationPrecision
): AlarmRuleDto | null {
  const action = locationAction(kind, precision);
  if (action === "show") return rule;
  if (action === "drop") return null;
  return { ...rule, lowAlarm: cityRound(rule.lowAlarm), highAlarm: cityRound(rule.highAlarm) };
}

export function toAlarmRulesDto(raw: AlarmRulesResponse, idSite: number, precision: LocationPrecision): AlarmRulesDto {
  const attributes = new Map(raw.attributes.map((attribute) => [attribute.idDataAttribute, attribute]));
  const devices = raw.devices;
  let withheld = 0;
  const rules = raw.alarms.flatMap((rule): AlarmRuleDto[] => {
    const attribute = attributes.get(rule.idDataAttribute);
    const instance = rule.instance ?? null;
    const deviceType = attribute?.idDeviceType ?? null;
    const device =
      deviceType === null
        ? undefined
        : devices.find(
            (candidate) => candidate.idDeviceType === deviceType && (candidate.instance ?? null) === instance
          );
    const enumValues = rule.enumValues?.map(finiteOrNull).filter((value) => value !== null) ?? null;
    const dto: AlarmRuleDto = {
      idDataAttribute: rule.idDataAttribute,
      code: blankToNull(attribute?.code),
      description: blankToNull(attribute?.description),
      unit: unitFromFormat(attribute?.formatWithUnit),
      device: blankToNull(device?.customName) ?? blankToNull(device?.deviceName),
      instance,
      enabled: flag(rule.AlarmEnabled, rule.alarmEnabled),
      notifyAfterS: finiteOrNull(rule.NotifyAfterSeconds ?? rule.notifyAfterSeconds),
      lowAlarm: finiteOrNull(rule.lowAlarm),
      lowAlarmHysteresis: finiteOrNull(rule.lowAlarmHysteresis),
      highAlarm: finiteOrNull(rule.highAlarm),
      highAlarmHysteresis: finiteOrNull(rule.highAlarmHysteresis),
      enumValues
    };
    // Fail closed, as the widget path does: a rule whose attribute VRM sent no code or description
    // for cannot be shown to be harmless, so below exact it is treated as a position.
    const identified = blankToNull(attribute?.code) !== null || blankToNull(attribute?.description) !== null;
    const kind = identified
      ? locationAttributeKind(attribute?.code, attribute?.formatWithUnit, attribute?.description)
      : "other";
    const shown = applyRuleLocation(dto, kind, precision);
    if (shown === null) withheld += 1;
    return shown === null ? [] : [shown];
  });
  return {
    idSite,
    rules,
    notifiedUserCount: raw.users.filter((user) => flag(user.receivesAlarmNotifications)).length,
    locationWithheld: withheld
  };
}
