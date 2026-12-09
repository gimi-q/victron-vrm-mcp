/**
 * Alarms domain: VRM endpoint wrappers.
 *
 * Two different things share the word "alarm" in VRM:
 * - GET /installations/{idSite}/alarm-log is the fault history: one record per alarm event with
 *   started and cleared times. Active events come first, then cleared ones, each newest first.
 * - GET /installations/{idSite}/alarms is the configured alarm RULES (thresholds and delays),
 *   not what happened. An empty rule list does not mean no faults occurred.
 *
 * Schemas follow the official OpenAPI fragments (2026-12-02) and the live demo shape, which
 * differs in one place: alarm-log `type` is a string ("float", "alarm monitor") live, an integer
 * in the spec. Both are accepted.
 */
import * as z from "zod";
import { isVrmError } from "../errors.js";
import type { VrmClient } from "../http.js";

/** Numbers VRM sometimes sends as strings. */
const NumberLike = z.union([z.number(), z.string()]).nullish();

export const AlarmLogRecord = z.object({
  idAlarm: z.int(),
  instance: z.int().nullish(),
  type: z.union([z.string(), z.number()]).nullish(),
  description: z.string().nullish(),
  started: z.number(),
  cleared: z.number().nullish(),
  idDataAttribute: z.int().nullish(),
  isActive: z.union([z.number(), z.boolean()]).nullish(),
  device: z.string().nullish(),
  customName: z.string().nullish(),
  nameEnum: z.string().nullish()
});
export type AlarmLogRecord = z.infer<typeof AlarmLogRecord>;

/** GET /installations/{idSite}/alarm-log. Live demo shape: test/fixtures/alarms/alarm-log.json. */
export const AlarmLogResponse = z.object({
  success: z.literal(true),
  records: z.array(AlarmLogRecord),
  num_records: z.int().nonnegative().nullish()
});

export interface AlarmLogQuery {
  readonly start?: number;
  readonly end?: number;
  readonly page: number;
  readonly count: number;
}

export interface AlarmLogPage {
  readonly records: readonly AlarmLogRecord[];
  /** Matching records across all pages, or null when VRM does not say. */
  readonly total: number | null;
}

/** VRM's documented "nothing matched" answer: HTTP 200, success:false, error_code no_results_found. */
export function isNoResults(error: unknown): boolean {
  return isVrmError(error) && error.code === "api_error" && error.vrmErrorCode === "no_results_found";
}

/**
 * Fetches one page of the alarm log. An empty result is a success (VRM reports it as an error
 * with error_code no_results_found); every other failure propagates.
 */
export async function getAlarmLog(
  vrm: VrmClient,
  idSite: number,
  query: AlarmLogQuery,
  signal?: AbortSignal
): Promise<AlarmLogPage> {
  try {
    const { data } = await vrm.getJson(
      { route: "installations.alarmLog", params: { idSite }, query: { ...query }, signal },
      AlarmLogResponse
    );
    return { records: data.records, total: data.num_records ?? null };
  } catch (error) {
    if (isNoResults(error)) return { records: [], total: 0 };
    throw error;
  }
}

export const AlarmRule = z.object({
  idDataAttribute: z.int(),
  instance: z.int().nullish(),
  // Float rules use PascalCase, enum rules camelCase (documented VRM quirk).
  AlarmEnabled: NumberLike,
  alarmEnabled: NumberLike,
  NotifyAfterSeconds: NumberLike,
  notifyAfterSeconds: NumberLike,
  highAlarm: NumberLike,
  highAlarmHysteresis: NumberLike,
  lowAlarm: NumberLike,
  lowAlarmHysteresis: NumberLike,
  enumValues: z.array(z.union([z.number(), z.string()])).nullish()
});
export type AlarmRule = z.infer<typeof AlarmRule>;

export const AlarmAttribute = z.object({
  idDataAttribute: z.int(),
  code: z.string().nullish(),
  description: z.string().nullish(),
  formatWithUnit: z.string().nullish(),
  dataType: z.string().nullish(),
  idDeviceType: z.int().nullish()
});
export type AlarmAttribute = z.infer<typeof AlarmAttribute>;

export const AlarmDevice = z.object({
  instance: z.int().nullish(),
  idDeviceType: z.int().nullish(),
  deviceName: z.string().nullish(),
  customName: z.string().nullish()
});
export type AlarmDevice = z.infer<typeof AlarmDevice>;

/** GET /installations/{idSite}/alarms (configured rules). Shape: test/fixtures/alarms/rules.json. */
export const AlarmRulesResponse = z.object({
  success: z.literal(true),
  alarms: z.array(AlarmRule),
  devices: z
    .array(AlarmDevice)
    .nullish()
    .transform((value) => value ?? []),
  // Only counted; names and emails of other people never leave this module.
  users: z
    .array(z.object({ receivesAlarmNotifications: NumberLike }))
    .nullish()
    .transform((value) => value ?? []),
  attributes: z
    .array(AlarmAttribute)
    .nullish()
    .transform((value) => value ?? [])
});
export type AlarmRulesResponse = z.infer<typeof AlarmRulesResponse>;

export async function getAlarmRules(vrm: VrmClient, idSite: number, signal?: AbortSignal): Promise<AlarmRulesResponse> {
  return (await vrm.getJson({ route: "installations.alarms", params: { idSite }, signal }, AlarmRulesResponse)).data;
}
