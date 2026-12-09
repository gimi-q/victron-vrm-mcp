/**
 * Time, paging, site-id and unit fields shared by the alarms, diagnostics and dess DTOs (ADR-006).
 *
 * - An instant is one site-local ISO 8601 string with its UTC offset
 *   ("2026-12-07T13:00:00+01:00", from localIsoOrNull in src/time.ts). Each result names its
 *   zone once in `timeZone`.
 *   VRM's alarm-log and diagnostics responses do not say which zone the site is in, so those
 *   tools take an optional timeZone input (from the installation list) and fall back to UTC.
 * - Epoch values from VRM are seconds, but a value in milliseconds is detected and converted
 *   (toEpochMs), so a unit change on VRM's side cannot shift dates by a factor of 1000.
 * - Epoch inputs from the model go through vrmSeconds, which accepts either unit and rejects
 *   values outside 2000..2100 instead of sending VRM a nonsense window.
 *
 * Runtime-agnostic: no Node imports.
 */
import * as z from "zod";
import { canonicalTimeZone, isPlausibleEpochMs, isValidTimeZone, toEpochMs, toEpochSeconds } from "../time.js";
import { VrmError } from "../vrm/errors.js";

/** A nullable instant field: site-local ISO 8601 with offset. */
export const LocalTimeDto = z.string().nullable();

export const DEFAULT_TIME_ZONE = "UTC";

/** Site id input shared by the site-scoped tools of these domains. */
export const SiteIdInput = z.int().positive().describe("From vrm_list_installations");

export const TimeZoneInput = z
  .string()
  .max(64)
  .refine(isValidTimeZone, { error: "not a known IANA time zone" })
  // One spelling per zone downstream ("europe/paris" -> "Europe/Paris"; WS3 F6).
  .overwrite((zone) => canonicalTimeZone(zone) ?? zone)
  .optional()
  .describe("Site IANA zone; default UTC");

/** An epoch input from the model, in seconds or milliseconds, as the whole seconds VRM expects. */
export function vrmSeconds(name: string, value: number): number {
  if (!isPlausibleEpochMs(toEpochMs(value))) {
    throw new VrmError("bad_request", {
      what: `Invalid ${name}`,
      why: `${value} is not a Unix time between 2000 and 2100 (seconds or milliseconds)`
    });
  }
  return toEpochSeconds(value);
}

/** Optional start/end window. VRM applies end only together with start, so end alone is refused. */
export function vrmWindow(start: number | undefined, end: number | undefined): { start?: number; end?: number } {
  if (start === undefined) {
    if (end !== undefined) {
      throw new VrmError("bad_request", { what: "Invalid end", why: "end needs start; VRM ignores end on its own" });
    }
    return {};
  }
  const from = vrmSeconds("start", start);
  if (end === undefined) return { start: from };
  const to = vrmSeconds("end", end);
  if (to < from) throw new VrmError("bad_request", { what: "Invalid end", why: "end is before start" });
  return { start: from, end: to };
}

export const PagingDto = z.object({
  page: z.int(),
  count: z.int(),
  total: z.int().nullable().describe("All pages"),
  nextPage: z.int().nullable()
});
export type PagingDto = z.infer<typeof PagingDto>;

/** Paging block. Without a total, a full page is assumed to have a successor. */
export function paging(page: number, count: number, returned: number, total: number | null): PagingDto {
  const more = total === null ? returned >= count : page * count < total;
  return { page, count, total, nextPage: more ? page + 1 : null };
}

/**
 * The unit in a VRM format string: "%.1F V" -> "V", "%.0F %%" -> "%", "%s" -> null.
 * printf conversions are removed and "%%" becomes "%".
 */
export function unitFromFormat(format: string | null | undefined): string | null {
  if (format === null || format === undefined) return null;
  const unit = format
    .replace(/%[-+ 0#]*\d*(?:\.\d+)?[a-zA-Z]/g, "")
    .replace(/%%/g, "%")
    .trim();
  return unit === "" ? null : unit;
}
