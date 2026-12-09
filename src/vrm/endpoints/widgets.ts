/**
 * Widgets domain: the undocumented but maintained VRM dashboard widgets
 * (GET /installations/{idSite}/widgets/{name}) and the canary that detects when VRM removes one.
 *
 * The widget names are the allowlist in src/vrm/routes.ts (WIDGETS). Each name was live-verified
 * against the public demo installation on WIDGETS_VERIFIED_AT; the evidence is the fixture
 * test/fixtures/widgets/verification.json. MeteorologicalSensor, documented in 2024, answers 404
 * "Child not found" and is not in the list.
 *
 * VRM answers in three shapes, all under records.data keyed by data attribute id:
 * - values: { code, secondsAgo, rawValue, formattedValue, ... } (summary and status widgets)
 * - states: { "0": { "0": value, "1": startS, "2": endS }, ... } plus records.enums (state history)
 * - graph:  [[timeS, value], ...] (Graph)
 * The schemas below accept all three without guessing; src/dto/widgets.ts classifies each entry.
 *
 * Runtime-agnostic: no Node imports.
 */
import * as z from "zod";
import { isVrmError } from "../errors.js";
import { WIDGETS } from "../routes.js";
import type { VrmClient, VrmResponse } from "../http.js";
import type { QueryInit } from "../routes.js";

export type WidgetName = (typeof WIDGETS)[number];

/** Date the widget allowlist was last checked against the live demo account. */
export const WIDGETS_VERIFIED_AT = "2026-12-07";

/** PHP serialises an empty associative array as []; treat it as an empty object. */
const phpRecord = <T extends z.ZodType>(value: T) =>
  z.preprocess((input) => (Array.isArray(input) && input.length === 0 ? {} : input), z.record(z.string(), value));

const Scalar = z.union([z.string(), z.number()]);

export const AttributeMeta = z.object({
  code: z.string(),
  description: z.string().nullish(),
  formatWithUnit: z.string().nullish()
});

/** One current value (summary and status widgets). */
export const ValueEntry = z.object({
  code: z.string(),
  idDataAttribute: z.int().nullish(),
  dataAttributeName: z.string().nullish(),
  secondsAgo: z.number().nullish(),
  rawValue: Scalar.nullish(),
  value: Scalar.nullish(),
  formattedValue: z.string().nullish(),
  formatWithUnit: z.string().nullish()
});
export type ValueEntry = z.infer<typeof ValueEntry>;

/** State history: interval index -> { 0: state value, 1: start (Unix s), 2: end (Unix s) }. */
export const StatesEntry = z.record(
  z.string().regex(/^\d+$/),
  z.object({ 0: Scalar.nullable(), 1: z.number(), 2: z.number().nullable() })
);
export type StatesEntry = z.infer<typeof StatesEntry>;

/** Graph series: [Unix s, value] pairs. VRM may append more columns; they are ignored. */
export const GraphEntry = z.array(z.tuple([z.number(), z.number().nullable()]).rest(z.unknown()));
export type GraphEntry = z.infer<typeof GraphEntry>;

export const WidgetResponse = z.object({
  success: z.literal(true),
  records: z.object({
    data: phpRecord(z.unknown()),
    meta: phpRecord(AttributeMeta).optional(),
    enums: phpRecord(phpRecord(Scalar)).optional(),
    attributeOrder: z.array(z.int()).optional()
  })
});
export type WidgetResponse = z.infer<typeof WidgetResponse>;

export interface WidgetRequest {
  readonly idSite: number;
  readonly widget: WidgetName;
  readonly instance?: number | undefined;
  /** Unix seconds. */
  readonly start?: number | undefined;
  /** Unix seconds. */
  readonly end?: number | undefined;
  readonly attributeCodes?: readonly string[] | undefined;
}

/** The query string VRM expects for a widget call; absent fields are not sent. */
export function widgetQuery(request: WidgetRequest): QueryInit {
  return {
    instance: request.instance,
    start: request.start,
    end: request.end,
    "attributeCodes[]": request.attributeCodes
  };
}

/** GET /installations/{idSite}/widgets/{widget}. Live demo shapes: test/fixtures/widgets/*.json. */
export function getWidget(
  vrm: VrmClient,
  request: WidgetRequest,
  signal?: AbortSignal
): Promise<VrmResponse<WidgetResponse>> {
  return vrm.getJson(
    {
      route: "installations.widget",
      params: { idSite: request.idSite, widget: request.widget },
      query: widgetQuery(request),
      signal
    },
    WidgetResponse
  );
}

// ---------------------------------------------------------------------------------------------
// Canary (run on a schedule by scripts/widget-canary.ts against the demo account)
// ---------------------------------------------------------------------------------------------

export type CanaryStatus = "ok" | "removed" | "shape_changed" | "error";

export interface CanaryResult {
  readonly widget: WidgetName;
  readonly status: CanaryStatus;
  readonly detail: string | null;
}

export interface CanaryReport {
  /** pass: every widget answered; fail: a widget is gone or changed shape; inconclusive: no verdict. */
  readonly verdict: "pass" | "fail" | "inconclusive";
  readonly results: readonly CanaryResult[];
}

/** The public demo installation and a device instance for each widget that needs one. */
export const DEMO_CANARY_SITE = 151734;
/** Device instances on the demo site (from its system overview, 2026-12-07). */
const DEMO_INSTANCES: Partial<Record<WidgetName, number>> = {
  Graph: 288,
  VeBusState: 257,
  InverterChargerState: 257,
  Status: 257,
  VeBusWarningsAndAlarms: 257,
  InverterChargerWarningsAndAlarms: 257,
  BatterySummary: 288,
  HistoricData: 288,
  SolarChargerSummary: 256,
  SolarChargerRelayState: 256,
  TankSummary: 20,
  TempSummaryAndGraph: 24,
  DCMeter: 40
};
export const DEMO_CANARY_PROBES: readonly Omit<WidgetRequest, "idSite">[] = WIDGETS.map((widget) => {
  const instance = DEMO_INSTANCES[widget];
  return {
    widget,
    ...(instance === undefined ? {} : { instance }),
    ...(widget === "Graph" ? { attributeCodes: ["SOC"] } : {})
  };
});

function canaryStatus(error: unknown): CanaryResult["status"] {
  if (!isVrmError(error)) return "error";
  if (error.code === "not_found") return "removed";
  if (error.code === "invalid_response") return "shape_changed";
  return "error";
}

/** Verdict over a set of results: any removal or shape change fails; all errors is inconclusive. */
export function canaryVerdict(results: readonly CanaryResult[]): CanaryReport["verdict"] {
  if (results.some((result) => result.status === "removed" || result.status === "shape_changed")) return "fail";
  // every() is true for an empty list: no results is no verdict.
  if (results.every((result) => result.status === "error")) return "inconclusive";
  return "pass";
}

/** Process exit code for scripts/widget-canary.ts: 0 pass, 1 fail, 2 inconclusive. */
export function canaryExitCode(verdict: CanaryReport["verdict"]): 0 | 1 | 2 {
  const codes = { pass: 0, fail: 1, inconclusive: 2 } as const;
  return codes[verdict];
}

/**
 * Calls every probe in order (sequentially, to stay far below the VRM rate limit) and classifies
 * the outcome. A widget is "removed" only on 404; rate limits, timeouts and network failures are
 * "error" and never fail the run on their own.
 */
export async function runWidgetCanary(
  vrm: VrmClient,
  idSite: number,
  probes: readonly Omit<WidgetRequest, "idSite">[],
  signal?: AbortSignal
): Promise<CanaryReport> {
  const results: CanaryResult[] = [];
  for (const probe of probes) {
    try {
      await getWidget(vrm, { ...probe, idSite }, signal);
      results.push({ widget: probe.widget, status: "ok", detail: null });
    } catch (error) {
      results.push({
        widget: probe.widget,
        status: canaryStatus(error),
        detail: error instanceof Error ? error.message : String(error)
      });
    }
  }
  return { verdict: canaryVerdict(results), results };
}
