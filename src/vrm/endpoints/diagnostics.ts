/**
 * Diagnostics domain: VRM endpoint wrappers for device diagnostics, the data-attribute catalogue
 * and the firmware library.
 *
 * - GET /installations/{idSite}/diagnostics: latest logged value per device attribute; paged by
 *   `page` (from 1) and `count` (VRM default 100). The spec types `records` as one object; real
 *   responses are arrays. Both are accepted and normalised to an array.
 * - GET /data-attributes: an object keyed by idDataAttribute (as a string). No query parameters.
 * - GET /firmwares: no longer in the public spec but live; it answers 400 unless both
 *   feedChannel and victronConnectVersion are given (live probe 2026-12-07).
 */
import * as z from "zod";
import type { VrmClient } from "../http.js";

const Scalar = z.union([z.string(), z.number()]).nullish();

export const DiagnosticRecord = z.object({
  timestamp: z.number().nullish(),
  Device: z.string().nullish(),
  instance: z.int().nullish(),
  idDataAttribute: z.int().nullish(),
  description: z.string().nullish(),
  formatWithUnit: z.string().nullish(),
  code: z.string().nullish(),
  formattedValue: Scalar,
  rawValue: Scalar
});
export type DiagnosticRecord = z.infer<typeof DiagnosticRecord>;

/** GET /installations/{idSite}/diagnostics. Shape: test/fixtures/diagnostics/diagnostics.json. */
export const DiagnosticsResponse = z.object({
  success: z.literal(true),
  records: z.union([z.array(DiagnosticRecord), DiagnosticRecord.transform((record) => [record])]),
  num_records: z.int().nonnegative().nullish()
});

export interface DiagnosticsPage {
  readonly records: readonly DiagnosticRecord[];
  readonly total: number | null;
}

export async function getDiagnostics(
  vrm: VrmClient,
  idSite: number,
  query: { readonly page: number; readonly count: number },
  signal?: AbortSignal
): Promise<DiagnosticsPage> {
  const { data } = await vrm.getJson(
    { route: "installations.diagnostics", params: { idSite }, query: { ...query }, signal },
    DiagnosticsResponse
  );
  return { records: data.records, total: data.num_records ?? null };
}

export const DataAttribute = z.object({
  code: z.string().nullish(),
  dataType: z.string().nullish(),
  description: z.string().nullish(),
  formatWithUnit: z.string().nullish()
});
export type DataAttribute = z.infer<typeof DataAttribute>;

/**
 * GET /data-attributes: { "<idDataAttribute>": { code, dataType, description, formatWithUnit } }.
 * Keys that are not numeric ids (a `success` flag, should VRM add one) are ignored.
 */
export const DataAttributesResponse = z
  .record(z.string(), z.unknown())
  .transform((body) => Object.entries(body).filter(([key]) => /^\d+$/.test(key)))
  .pipe(z.array(z.tuple([z.string(), DataAttribute])))
  .transform((entries) => entries.map(([id, attribute]) => ({ idDataAttribute: Number(id), ...attribute })));
export type DataAttributeEntry = z.output<typeof DataAttributesResponse>[number];

export async function getDataAttributes(vrm: VrmClient, signal?: AbortSignal): Promise<DataAttributeEntry[]> {
  return (await vrm.getJson({ route: "dataAttributes.list", signal }, DataAttributesResponse)).data;
}

export const Firmware = z.object({
  idProduct: z.string(),
  firmwareVersion: z.int().nullish(),
  minVersion: z.string().nullish(),
  minVersionSettings: z.string().nullish(),
  fileName: z.string().nullish(),
  md5sum: z.string().nullish(),
  idRelease: z.int().nullish()
});
export type Firmware = z.infer<typeof Firmware>;

/** GET /firmwares. Live demo shape: test/fixtures/diagnostics/firmwares.json (download URLs dropped). */
export const FirmwaresResponse = z.object({ success: z.literal(true), firmwares: z.array(Firmware) });

export async function getFirmwares(
  vrm: VrmClient,
  query: { readonly feedChannel: string; readonly victronConnectVersion: string },
  signal?: AbortSignal
): Promise<Firmware[]> {
  return (await vrm.getJson({ route: "firmwares.list", query: { ...query }, signal }, FirmwaresResponse)).data
    .firmwares;
}
