/**
 * Alarms domain tools: the alarm/fault history and the configured alarm rules. Keep this file
 * declarative; logic lives in src/vrm/endpoints/alarms.ts and src/dto/alarms.ts.
 *
 * vrm_get_alarm_rules replaces the pre-1.0 vrm_get_alarms, which was named and described as if it
 * returned alarm events. See docs/MIGRATION notes in the B1-C result.
 */
import * as z from "zod";
import { AlarmLogDto, AlarmRulesDto, toAlarmLogDto, toAlarmRulesDto } from "../dto/alarms.js";
import { DEFAULT_TIME_ZONE, SiteIdInput, TimeZoneInput, vrmWindow } from "../dto/vrm-fields.js";
import { defineTool, registerVrmTool } from "../registry.js";
import { getAlarmLog, getAlarmRules } from "../vrm/endpoints/alarms.js";
import type { ToolHost } from "../registry.js";

export const getAlarmLogTool = defineTool({
  name: "vrm_get_alarm_log",
  title: "Get alarm history",
  toolset: "alarms",
  description:
    "Get a site's alarm and fault history: what, which device, started and cleared (local ISO times). Active first, then newest. start/end in Unix seconds; count max 1000; follow paging.nextPage. No events is an empty list.",
  input: z.strictObject({
    idSite: SiteIdInput,
    start: z.int().positive().optional().describe("From, Unix s"),
    end: z.int().positive().optional().describe("To, Unix s; needs start"),
    page: z.int().min(1).max(10_000).default(1).describe("From 1"),
    count: z.int().min(1).max(1000).default(100).describe("Page size"),
    timeZone: TimeZoneInput
  }),
  output: AlarmLogDto,
  handler: async (args, ctx) => {
    const window = vrmWindow(args.start, args.end);
    const raw = await getAlarmLog(ctx.vrm, args.idSite, { ...window, page: args.page, count: args.count }, ctx.signal);
    return toAlarmLogDto(raw, {
      idSite: args.idSite,
      page: args.page,
      count: args.count,
      timeZone: args.timeZone ?? DEFAULT_TIME_ZONE,
      nowMs: ctx.now()
    });
  }
});

export const getAlarmRulesTool = defineTool({
  name: "vrm_get_alarm_rules",
  title: "Get configured alarm rules",
  toolset: "alarms",
  description:
    "Get a site's configured alarm rules: attribute, low/high thresholds and hysteresis in its unit, notify delay in seconds. Settings, not events (see vrm_get_alarm_log). Needs admin rights.",
  input: z.strictObject({ idSite: SiteIdInput }),
  output: AlarmRulesDto,
  errorHints: { forbidden: { hint: "Alarm rules need admin rights on the site.", nextTool: "vrm_get_alarm_log" } },
  handler: async (args, ctx) =>
    toAlarmRulesDto(await getAlarmRules(ctx.vrm, args.idSite, ctx.signal), args.idSite, ctx.config.locationPrecision)
});

export function register(host: ToolHost): void {
  registerVrmTool(host, getAlarmLogTool);
  registerVrmTool(host, getAlarmRulesTool);
}
