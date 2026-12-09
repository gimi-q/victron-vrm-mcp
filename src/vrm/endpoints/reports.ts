/**
 * reports domain: the VRM Reports API (host vrm-reports-api.victronenergy.com, pinned in the core;
 * spec https://vrm-reports-api.victronenergy.com/docs/openapi-spec, SHA-256 9130ac4b..., fetched
 * 2026-12-07). Behaviour checked live against the demo account on the same day:
 *
 * - GET /download answers 200 with the file (text/csv or an xlsx body), or 202 with
 *   {"message": "...You will receive an email when it is ready."} when VRM decides to build the
 *   report offline. Then nothing is returned here; VRM emails the account owner.
 * - Ranges over 365 days answer 400 "The selected period is longer than the maximum of 365 days".
 * - POST /production-report and /alarms-report answer { status: true, data: [...] }; without
 *   siteIds they cover every site of the user, so callers must always pass siteIds.
 *
 * Owner: B1-B.
 */
import * as z from "zod";
import { sanitizeText } from "../../sanitize.js";
import { VrmError } from "../errors.js";
import type { VrmClient, VrmResponse } from "../http.js";

/** The Reports API refuses longer ranges; checked before the request. */
export const MAX_REPORT_DAYS = 365;

export const DOWNLOAD_TYPES = ["log", "kwh"] as const;
export type DownloadType = (typeof DOWNLOAD_TYPES)[number];
export const DOWNLOAD_FORMATS = ["csv", "xlsx", "xls"] as const;
export type DownloadFormat = (typeof DOWNLOAD_FORMATS)[number];

export const MIME_TYPES: Readonly<Record<DownloadFormat, string>> = {
  csv: "text/csv",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  xls: "application/vnd.ms-excel"
};

export interface DownloadQuery {
  readonly idSite: number;
  /** Unix seconds. */
  readonly startTime: number;
  /** Unix seconds. */
  readonly endTime: number;
  readonly type: DownloadType;
  readonly format: DownloadFormat;
}

export type DownloadResult =
  | { readonly kind: "file"; readonly contentType: string; readonly bytes: Uint8Array }
  | { readonly kind: "emailed"; readonly message: string };

const MessageResponse = z.object({ message: z.string() });
const FailureResponse = z.object({
  success: z.literal(false).optional(),
  status: z.literal(false).optional(),
  errors: z.union([z.array(z.string()), z.string()]).optional(),
  error: z.string().optional()
});

/** Used when a 202 body has no readable message. */
export const EMAILED_FALLBACK = "VRM is generating the report and will email it to the account owner.";

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * GET /download. Returns the file bytes, or "emailed" for a 202. A 200 with a JSON body is not a
 * file: it is reported as api_error with VRM's message.
 */
export async function downloadReport(
  vrm: VrmClient,
  query: DownloadQuery,
  signal?: AbortSignal
): Promise<VrmResponse<DownloadResult>> {
  const response = await vrm.request<Uint8Array>({
    route: "reports.download",
    query: { ...query },
    responseType: "binary",
    signal
  });
  const text = (): string => decode(response.data);
  if (response.status === 202) {
    const parsed = MessageResponse.safeParse(parseJson(text()));
    const message = parsed.success && parsed.data.message.trim() !== "" ? parsed.data.message.trim() : EMAILED_FALLBACK;
    return { ...response, data: { kind: "emailed", message } };
  }
  if (/json/i.test(response.contentType)) {
    const failure = FailureResponse.safeParse(parseJson(text()));
    const errors = failure.success ? (failure.data.errors ?? failure.data.error) : undefined;
    throw new VrmError("api_error", {
      httpStatus: response.status,
      route: "reports.download",
      why:
        errors === undefined
          ? "VRM sent JSON instead of a report file"
          : // Stripped but not cut: this module knows no secrets, and a cut before redaction could
            // split one. The registry's errorResult redacts, then caps why at MAX_WHY_LENGTH.
            sanitizeText([errors].flat().join("; "), { maxLength: Number.POSITIVE_INFINITY })
    });
  }
  return { ...response, data: { kind: "file", contentType: response.contentType, bytes: response.data } };
}

const num = z.number().nullish();

/** One site in POST /production-report (spec ProductionReportRecord; units checked live: kWh). */
export const ProductionRecord = z.object({
  siteId: z.int(),
  siteName: z.string().nullish(),
  solarYield: num,
  gridYield: num,
  generatorYield: num,
  solarConsumption: num,
  gridConsumption: num,
  generatorConsumption: num,
  batteryConsumption: num,
  batteryCharge: num,
  batteryDischarge: num,
  gensetRunHours: num,
  gensetRunHoursFallback: z.boolean().nullish(),
  runHours: num,
  lastSeen: z.number().nullish(),
  firmwareVersion: z.string().nullish(),
  totalConsumption: num,
  totalYield: num
});
export type ProductionRecord = z.infer<typeof ProductionRecord>;

export const ProductionReportResponse = z.object({
  status: z.literal(true),
  data: z.array(ProductionRecord)
});
export type ProductionReportResponse = z.infer<typeof ProductionReportResponse>;

export interface ReportBody {
  /** Unix seconds. */
  readonly start: number;
  /** Unix seconds. */
  readonly end: number;
  readonly siteIds: readonly number[];
  /** IANA zone the report is computed in. */
  readonly timezone: string;
}

function requireSites(route: string, siteIds: readonly number[]): void {
  // Without siteIds the Reports API covers every site of the user: never send that.
  if (siteIds.length === 0) {
    throw new VrmError("bad_request", { what: "siteIds must name at least one site", route });
  }
}

export async function getProductionReport(
  vrm: VrmClient,
  body: ReportBody,
  signal?: AbortSignal
): Promise<VrmResponse<ProductionReportResponse>> {
  requireSites("reports.productionReport", body.siteIds);
  return vrm.getJson(
    { route: "reports.productionReport", body: { ...body, report_format: "json" }, signal },
    ProductionReportResponse
  );
}

/** POST /alarms-report rows. The spec leaves the fields open ("depend on SQL query output"). */
export const AlarmsReportResponse = z.object({
  status: z.literal(true),
  data: z.array(z.record(z.string(), z.unknown()))
});
export type AlarmsReportResponse = z.infer<typeof AlarmsReportResponse>;

export interface AlarmsReportBody extends ReportBody {
  readonly pageSize: number;
  readonly pageNumber: number;
}

export async function getAlarmsReport(
  vrm: VrmClient,
  body: AlarmsReportBody,
  signal?: AbortSignal
): Promise<VrmResponse<AlarmsReportResponse>> {
  requireSites("reports.alarmsReport", body.siteIds);
  return vrm.getJson(
    { route: "reports.alarmsReport", body: { ...body, report_format: "json" }, signal },
    AlarmsReportResponse
  );
}
