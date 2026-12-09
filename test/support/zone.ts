/**
 * Expected local times for tests, read from the runtime's own tzdata. Zone rules change between
 * releases (Africa/Casablanca is +01:00 in December 2026 under tzdata 2025b, +00:00 under 2026e),
 * so tests about a real site's zone derive the offset here instead of hard-coding one answer.
 * Independent of src/time.ts on purpose: it checks that code rather than repeating it.
 */
const MINUTE_MS = 60_000;

/** The zone's UTC offset in minutes at an instant, e.g. 60 for +01:00. */
export function zoneOffset(timeZone: string, epochMs: number): number {
  const name = new Intl.DateTimeFormat("en-US", { timeZone, timeZoneName: "longOffset" })
    .formatToParts(epochMs)
    .find((part) => part.type === "timeZoneName")?.value;
  const match = /^GMT(?:([+-])(\d{2}):(\d{2}))?$/.exec(name ?? "");
  if (match === null) throw new Error(`unexpected offset name ${String(name)} for ${timeZone}`);
  if (match[1] === undefined) return 0;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return match[1] === "-" ? -minutes : minutes;
}

/** The instant as local ISO 8601 with the zone's offset: 2026-12-07T13:00:00+01:00. */
export function localIsoIn(timeZone: string, epochMs: number): string {
  const offset = zoneOffset(timeZone, epochMs);
  const wall = new Date(epochMs + offset * MINUTE_MS).toISOString().slice(0, 19);
  const abs = Math.abs(offset);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${wall}${offset < 0 ? "-" : "+"}${hh}:${mm}`;
}

/** The instant a local wall time names in the zone (month 1-12). Not for times inside a DST gap. */
export function wallInZone(timeZone: string, year: number, month: number, day: number, hour = 0): number {
  const asUtc = Date.UTC(year, month - 1, day, hour);
  const guess = asUtc - zoneOffset(timeZone, asUtc) * MINUTE_MS;
  return asUtc - zoneOffset(timeZone, guess) * MINUTE_MS;
}

/** The timeBasis parseReportCsv should pick when a file labels the zone with a written offset. */
export function expectedBasis(timeZone: string, writtenOffset: number, epochMs: number): "zone" | "offset" {
  return zoneOffset(timeZone, epochMs) === writtenOffset ? "zone" : "offset";
}
