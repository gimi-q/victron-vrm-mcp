/**
 * Diagnostics domain DTOs: device diagnostics (with staleness), the data-attribute catalogue and
 * the firmware library.
 *
 * Staleness: each diagnostic value carries the time it was last logged. A value older than
 * staleAfterS (default DEFAULT_STALE_AFTER_S, twice the GX default logging interval of 15
 * minutes) is flagged stale, which usually means the device or the GX is offline.
 *
 * Runtime-agnostic: no Node imports.
 */
import * as z from "zod";
import { toEpochMs, localIsoOrNull } from "../time.js";
import { finiteOrNull } from "../units.js";
import { cityRound, locationAction, locationAttributeKind } from "./location.js";
import { LocalTimeDto, PagingDto, paging, unitFromFormat } from "./vrm-fields.js";
import type { LocationPrecision } from "./location.js";
import type { DataAttributeEntry, DiagnosticsPage, Firmware } from "../vrm/endpoints/diagnostics.js";

/** 30 minutes: two GX logging intervals at the default 15-minute setting. */
export const DEFAULT_STALE_AFTER_S = 1800;

const textOrNull = (value: string | number | null | undefined): string | null => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text === "" ? null : text;
};

export const DiagnosticDto = z.object({
  code: z.string().nullable(),
  description: z.string().nullable(),
  value: z.string().nullable().describe("As VRM formats it"),
  rawValue: z.union([z.number(), z.string()]).nullable(),
  unit: z.string().nullable(),
  device: z.string().nullable(),
  instance: z.int().nullable(),
  idDataAttribute: z.int().nullable(),
  loggedAt: LocalTimeDto,
  ageS: z.int().nullable(),
  stale: z.boolean().describe("ageS over staleAfterS, or unknown")
});
export type DiagnosticDto = z.infer<typeof DiagnosticDto>;

export const DiagnosticsDto = z.object({
  idSite: z.int(),
  staleAfterS: z.int(),
  staleCount: z.int(),
  timeZone: z.string(),
  records: z.array(DiagnosticDto),
  locationWithheld: z.int().describe("GPS values hidden by VRM_LOCATION_PRECISION"),
  paging: PagingDto
});
export type DiagnosticsDto = z.infer<typeof DiagnosticsDto>;

export interface DiagnosticsFilter {
  /** Attribute codes to keep (exact, case-sensitive as VRM codes are). */
  readonly codes?: readonly string[] | undefined;
  /** Case-insensitive substring of the device name. */
  readonly device?: string | undefined;
  readonly instance?: number | undefined;
}

export interface DiagnosticsOptions {
  readonly idSite: number;
  readonly page: number;
  readonly count: number;
  readonly staleAfterS: number;
  readonly timeZone: string;
  readonly nowMs: number;
  readonly filter: DiagnosticsFilter;
  readonly locationPrecision: LocationPrecision;
}

export function matchesFilter(dto: DiagnosticDto, filter: DiagnosticsFilter): boolean {
  if (filter.codes !== undefined && filter.codes.length > 0 && !filter.codes.includes(dto.code ?? "")) return false;
  if (filter.instance !== undefined && dto.instance !== filter.instance) return false;
  if (filter.device !== undefined && dto.device?.toLowerCase().includes(filter.device.toLowerCase()) !== true) {
    return false;
  }
  return true;
}

export function toDiagnosticDto(
  record: DiagnosticsPage["records"][number],
  options: Pick<DiagnosticsOptions, "staleAfterS" | "timeZone" | "nowMs">
): DiagnosticDto {
  const loggedAt = localIsoOrNull(record.timestamp, options.timeZone);
  const ageS =
    loggedAt === null ? null : Math.max(0, Math.round((options.nowMs - toEpochMs(record.timestamp as number)) / 1000));
  return {
    code: textOrNull(record.code),
    description: textOrNull(record.description),
    value: textOrNull(record.formattedValue),
    rawValue: finiteOrNull(record.rawValue) ?? textOrNull(record.rawValue),
    unit: unitFromFormat(record.formatWithUnit),
    device: textOrNull(record.Device),
    instance: record.instance ?? null,
    idDataAttribute: record.idDataAttribute ?? null,
    loggedAt,
    ageS,
    stale: ageS === null || ageS > options.staleAfterS
  };
}

/**
 * Applies VRM_LOCATION_PRECISION to one diagnostic (ADR-005): a GPS latitude or longitude is
 * rounded at city and dropped at none, altitude, speed and course are dropped below exact, and so
 * is a value with neither code nor description.
 * Returns null when the record is withheld.
 */
export function applyDiagnosticLocation(dto: DiagnosticDto, precision: LocationPrecision): DiagnosticDto | null {
  // Fail closed, as the widget path does: a value VRM sent without a code or description cannot be
  // shown to be harmless, so below exact it is treated as a position.
  const identified = dto.code !== null || dto.description !== null;
  const kind = identified ? locationAttributeKind(dto.code, dto.unit, dto.description) : "other";
  const action = locationAction(kind, precision);
  if (action === "show") return dto;
  const rounded = action === "round" && typeof dto.rawValue === "number" ? cityRound(dto.rawValue) : null;
  return rounded === null ? null : { ...dto, rawValue: rounded, value: String(rounded) };
}

export function toDiagnosticsDto(raw: DiagnosticsPage, options: DiagnosticsOptions): DiagnosticsDto {
  const matching = raw.records
    .map((record) => toDiagnosticDto(record, options))
    .filter((dto) => matchesFilter(dto, options.filter));
  const records = matching.flatMap((dto) => applyDiagnosticLocation(dto, options.locationPrecision) ?? []);
  return {
    idSite: options.idSite,
    staleAfterS: options.staleAfterS,
    timeZone: options.timeZone,
    staleCount: records.filter((record) => record.stale).length,
    records,
    locationWithheld: matching.length - records.length,
    paging: paging(options.page, options.count, raw.records.length, raw.total)
  };
}

// ---------------------------------------------------------------------------------------------
// Data attribute catalogue
// ---------------------------------------------------------------------------------------------

export const DataAttributeDto = z.object({
  idDataAttribute: z.int(),
  code: z.string().nullable(),
  description: z.string().nullable(),
  unit: z.string().nullable(),
  dataType: z.string().nullable()
});
export type DataAttributeDto = z.infer<typeof DataAttributeDto>;

export const DataAttributesDto = z.object({
  total: z.int(),
  matched: z.int(),
  attributes: z.array(DataAttributeDto),
  nextOffset: z.int().nullable()
});
export type DataAttributesDto = z.infer<typeof DataAttributesDto>;

export interface SliceOptions {
  readonly search?: string | undefined;
  readonly limit: number;
  readonly offset: number;
}

const nextOffset = (offset: number, limit: number, matched: number): number | null =>
  offset + limit < matched ? offset + limit : null;

export function toDataAttributesDto(raw: readonly DataAttributeEntry[], options: SliceOptions): DataAttributesDto {
  const needle = options.search?.trim().toLowerCase() ?? "";
  const matching = raw
    .map((entry): DataAttributeDto => ({
      idDataAttribute: entry.idDataAttribute,
      code: textOrNull(entry.code),
      description: textOrNull(entry.description),
      unit: unitFromFormat(entry.formatWithUnit),
      dataType: textOrNull(entry.dataType)
    }))
    .filter(
      (dto) =>
        needle === "" ||
        dto.code?.toLowerCase().includes(needle) === true ||
        dto.description?.toLowerCase().includes(needle) === true
    )
    .sort((a, b) => a.idDataAttribute - b.idDataAttribute);
  return {
    total: raw.length,
    matched: matching.length,
    attributes: matching.slice(options.offset, options.offset + options.limit),
    nextOffset: nextOffset(options.offset, options.limit, matching.length)
  };
}

// ---------------------------------------------------------------------------------------------
// Firmware library
// ---------------------------------------------------------------------------------------------

export const FirmwareDto = z.object({
  idProduct: z.string(),
  version: z.string().nullable().describe("e.g. 3.21; 'build xx' = non-release"),
  firmwareVersion: z.int().nullable().describe("Raw VRM value"),
  minVersion: z.string().nullable().describe("Lowest version that can update"),
  fileName: z.string().nullable(),
  md5sum: z.string().nullable(),
  idRelease: z.int().nullable()
});
export type FirmwareDto = z.infer<typeof FirmwareDto>;

export const FirmwaresDto = z.object({
  total: z.int(),
  matched: z.int(),
  firmwares: z.array(FirmwareDto),
  nextOffset: z.int().nullable()
});
export type FirmwaresDto = z.infer<typeof FirmwaresDto>;

/**
 * Victron encodes firmware versions as hex: 0x321FF is 3.21, where the low byte 0xFF marks an
 * official release and any other value a test or beta build of that version.
 */
export function decodeFirmwareVersion(value: number | null | undefined): string | null {
  if (!Number.isSafeInteger(value) || (value as number) <= 0xff) return null;
  const digits = Math.floor((value as number) / 256).toString(16);
  const build = (value as number) % 256;
  const version = digits.length <= 2 ? `0.${digits.padStart(2, "0")}` : `${digits.slice(0, -2)}.${digits.slice(-2)}`;
  return build === 0xff ? version : `${version} build ${build.toString(16).padStart(2, "0")}`;
}

export function toFirmwaresDto(
  raw: readonly Firmware[],
  options: SliceOptions & { readonly productId?: string | undefined }
): FirmwaresDto {
  const product = options.productId?.trim().toLowerCase();
  const matching = raw
    .filter((firmware) => product === undefined || product === "" || firmware.idProduct.toLowerCase() === product)
    .map((firmware): FirmwareDto => ({
      idProduct: firmware.idProduct,
      version: decodeFirmwareVersion(firmware.firmwareVersion),
      firmwareVersion: firmware.firmwareVersion ?? null,
      minVersion: textOrNull(firmware.minVersion),
      fileName: textOrNull(firmware.fileName),
      md5sum: textOrNull(firmware.md5sum),
      idRelease: firmware.idRelease ?? null
    }));
  return {
    total: raw.length,
    matched: matching.length,
    firmwares: matching.slice(options.offset, options.offset + options.limit),
    nextOffset: nextOffset(options.offset, options.limit, matching.length)
  };
}
