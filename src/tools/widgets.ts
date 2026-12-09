/**
 * Widgets domain tools: one validated dispatcher, vrm_get_widget, in the opt-in `widgets`
 * toolset. It replaces the 24 pre-1.0 per-widget tools (see MIGRATION notes in the B1-D result).
 * Logic lives in src/vrm/endpoints/widgets.ts and src/dto/widgets.ts.
 *
 * Owner: B1-D.
 */
import * as z from "zod";
import {
  checkWidgetArgs,
  DEFAULT_MAX_INTERVALS,
  DEFAULT_MAX_POINTS,
  MAX_ATTRIBUTE_CODES,
  MAX_POINTS_LIMIT,
  toWidgetDto,
  WidgetDto
} from "../dto/widgets.js";
import { defineTool, registerVrmTool } from "../registry.js";
import { toEpochSeconds } from "../time.js";
import { getWidget } from "../vrm/endpoints/widgets.js";
import { WIDGETS } from "../vrm/routes.js";
import type { ToolHost } from "../registry.js";

const epoch = () => z.int().positive().optional().describe("Unix seconds (ms accepted); Graph and state widgets");

export const getWidgetTool = defineTool({
  name: "vrm_get_widget",
  title: "Get a VRM dashboard widget",
  toolset: "widgets",
  description:
    "Get one VRM dashboard widget for a device on an installation, normalised to records (attribute code, description, formatted value, raw value, unit, time) or, for Graph, time series. Use it for device detail the summary tools lack. Widgets: Graph (needs attributeCodes, accepts start/end); state history: VeBusState, InverterChargerState, ChargerRelayState, SolarChargerRelayState, GatewayRelayState, GatewayRelayTwoState, VeBusWarningsAndAlarms, InverterChargerWarningsAndAlarms; current values: Status, BatterySummary, SolarChargerSummary, EvChargerSummary, GlobalLinkSummary, MotorSummary, PVInverterStatus, TankSummary, TempSummaryAndGraph, DCMeter, BMSDiagnostics, LithiumBMS, HistoricData, IOExtenderInOut. Pass the device instance (integer) from the system overview, else most widgets return no values. Times are Unix seconds; Graph returns max 2000 points per series (default 300); state widgets the latest 50 intervals. GPS attributes follow VRM_LOCATION_PRECISION. One VRM request, cached 30 s.",
  input: z.strictObject({
    idSite: z.int().positive().describe("From vrm_list_installations"),
    widget: z.enum(WIDGETS).describe("Widget name"),
    instance: z.int().min(0).optional().describe("Device instance from vrm_get_system_overview"),
    start: epoch(),
    end: epoch(),
    attributeCodes: z
      .array(z.string().regex(/^[A-Za-z0-9_]{1,32}$/))
      .min(1)
      .max(MAX_ATTRIBUTE_CODES)
      .optional()
      .describe("Codes to plot, e.g. SOC, V"),
    maxPoints: z
      .int()
      .min(2)
      .max(MAX_POINTS_LIMIT)
      .optional()
      .describe("Graph: points per series; state widgets: latest intervals per attribute"),
    includeRaw: z
      .boolean()
      .optional()
      .describe(
        "Also return the untouched VRM payload if it fits half the output budget; needs VRM_LOCATION_PRECISION=exact"
      )
  }),
  output: WidgetDto,
  errorHints: {
    output_too_large: { hint: "Ask for fewer attributeCodes, a lower maxPoints, a shorter range or includeRaw=false." },
    not_found: { hint: "Check idSite. If the site exists, VRM may have retired this widget; report it in an issue." }
  },
  handler: async (args, ctx) => {
    const start = args.start === undefined ? undefined : toEpochSeconds(args.start);
    const end = args.end === undefined ? undefined : toEpochSeconds(args.end);
    const locationPrecision = ctx.config.locationPrecision;
    checkWidgetArgs({
      widget: args.widget,
      start,
      end,
      attributeCodes: args.attributeCodes,
      includeRaw: args.includeRaw,
      locationPrecision
    });
    const response = await getWidget(
      ctx.vrm,
      {
        idSite: args.idSite,
        widget: args.widget,
        instance: args.instance,
        start,
        end,
        attributeCodes: args.attributeCodes
      },
      ctx.signal
    );
    return toWidgetDto(response.data, {
      idSite: args.idSite,
      widget: args.widget,
      instance: args.instance ?? null,
      asOfMs: response.asOf,
      maxPoints: args.maxPoints ?? DEFAULT_MAX_POINTS,
      maxIntervals: args.maxPoints ?? DEFAULT_MAX_INTERVALS,
      includeRaw: args.includeRaw ?? false,
      locationPrecision,
      maxOutputBytes: ctx.config.maxOutputBytes
    });
  }
});

export function register(host: ToolHost): void {
  registerVrmTool(host, getWidgetTool);
}
