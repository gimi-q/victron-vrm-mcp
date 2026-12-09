/**
 * Number and unit helpers for DTOs. Output fields carry their unit as a suffix
 * (powerW, energyKwh, socPercent, voltageV, currentA, temperatureC), so the model never guesses.
 *
 * Runtime-agnostic: no Node imports.
 */

/** Canonical unit suffixes used in DTO field names. */
export const UNIT_SUFFIX = {
  W: "W",
  kW: "Kw",
  Wh: "Wh",
  kWh: "Kwh",
  V: "V",
  A: "A",
  percent: "Percent",
  celsius: "C",
  Hz: "Hz",
  VA: "Va",
  seconds: "S",
  ms: "Ms"
} as const;

export type Unit = keyof typeof UNIT_SUFFIX;

/** VRM unit strings (as found in attribute metadata) mapped to our units. */
const VRM_UNIT_ALIASES: Readonly<Record<string, Unit>> = {
  w: "W",
  kw: "kW",
  wh: "Wh",
  kwh: "kWh",
  v: "V",
  a: "A",
  "%": "percent",
  "\u00B0c": "celsius",
  degc: "celsius",
  c: "celsius",
  hz: "Hz",
  va: "VA",
  s: "seconds",
  ms: "ms"
};

/** Maps a VRM unit label to a known unit, or undefined when it is not one we model. */
export function parseVrmUnit(label: string): Unit | undefined {
  return VRM_UNIT_ALIASES[label.trim().toLowerCase()];
}

/** A finite number, or null. VRM sometimes sends numbers as strings, and sometimes "" or null. */
export function finiteOrNull(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") return parseDecimal(value);
  return null;
}

/**
 * Parses a decimal that may use a comma as the decimal separator (Reports API CSV in some
 * locales). Thousands separators are not accepted: "1,234.5" is ambiguous and returns null.
 */
export function parseDecimal(text: string): number | null {
  const trimmed = text.trim();
  if (!/^[-+]?(\d+([.,]\d+)?|[.,]\d+)([eE][-+]?\d+)?$/.test(trimmed)) return null;
  const value = Number(trimmed.replace(",", "."));
  return Number.isFinite(value) ? value : null;
}

/** Rounds to a number of decimals; null passes through. Avoids "-0". */
export function round(value: number | null, decimals = 2): number | null {
  if (value === null) return null;
  const factor = 10 ** decimals;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

export const whToKwh = (wh: number | null): number | null => (wh === null ? null : wh / 1000);
export const kwToW = (kw: number | null): number | null => (kw === null ? null : kw * 1000);

/** Clamps a state-of-charge style value into 0..100, or null when it is not a number. */
export function percentOrNull(value: unknown): number | null {
  const parsed = finiteOrNull(value);
  if (parsed === null) return null;
  return Math.min(100, Math.max(0, parsed));
}
