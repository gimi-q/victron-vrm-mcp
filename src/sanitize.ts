/**
 * Output sanitisation for user-authored text that VRM returns (site names, notes, device custom
 * names, tags, alarm names). These strings reach the model, so they are an indirect prompt
 * injection channel. This module removes characters that are invisible or reorder text, so what
 * the model reads is what a human sees. It is a filter, not an authorisation boundary.
 *
 * Policy
 * - Normalise to NFC (never NFKC: NFKC rewrites meaningful characters such as superscript two (U+00B2) or full-width
 *   CJK forms).
 * - Remove: Unicode tag characters U+E0000-E007F and the rest of that default-ignorable block
 *   (U+E0080-E00FF, U+E01F0-E0FFF); BiDi controls U+202A-202E, U+2066-2069, U+200E, U+200F,
 *   U+061C; zero-width and invisible characters U+200B, U+200C, U+2060-2065, U+FEFF, U+180E,
 *   U+00AD; deprecated format controls U+206A-206F; Hangul fillers U+115F, U+1160, U+3164,
 *   U+FFA0; the combining grapheme joiner U+034F; Khmer inherent vowels U+17B4, U+17B5;
 *   reserved specials U+FFF0-FFF8; musical symbol format controls U+1D173-1D17A; shorthand
 *   format controls U+1BCA0-1BCA3; Egyptian hieroglyph format controls U+13430-1343F; interlinear annotation controls U+FFF9-FFFB; C0/C1 control
 *   characters except TAB, LF and CR. Release review 2 (WS1 C4) closed these gaps; a property test
 *   checks that no other Default_Ignorable_Code_Point survives.
 * - Kept on purpose: Arabic number signs and the end-of-ayah mark (U+0600-0605, U+06DD). They
 *   are visible format characters (Cf), not default-ignorable, and Arabic text needs them.
 * - ZWJ (U+200D) policy: kept only inside an emoji ZWJ sequence, that is between an emoji (with
 *   an optional VS16 or skin-tone modifier) and a following emoji. Everywhere else it is removed.
 *   Cost: ZWJ-dependent shaping in some Indic scripts is lost; the letters themselves remain.
 * - Variation selectors (U+FE00-FE0F, U+E0100-E01EF) and Mongolian free variation selectors
 *   (U+180B-180D, U+180F) are kept only directly after a visible base character, at most one
 *   per base. Orphan or stacked selectors are removed (stacked
 *   selectors can smuggle hidden data).
 * - Consequence of removing tag characters: subdivision flags (England, Scotland, Wales) render
 *   as a plain black flag.
 * - Length cap in code points, never splitting a surrogate pair; a truncated string ends in an ellipsis (U+2026).
 *
 * Properties (fast-check tested): idempotent; output never longer than the NFC form of the input
 * nor the cap; contains no forbidden code point; Arabic, Hebrew, CJK and emoji ZWJ sequences
 * survive unchanged. NFC itself can lengthen a few composition-excluded code points (for example
 * U+0958 becomes two code units), so "never grows" is measured against the NFC form.
 *
 * Runtime-agnostic: no Node imports.
 */

export const DEFAULT_MAX_LENGTH = 2_000;
/** Cap for VRM's own wording copied into an error's `why` (and anything else an error repeats). */
export const MAX_WHY_LENGTH = 300;
export const ELLIPSIS = "\u2026";
const MAX_DEPTH = 32;

/**
 * Single code points that are always removed. The combining ones (U+034F, U+1160, U+17B4,
 * U+17B5) are alternatives outside the class, where they cannot read as combined with a neighbour.
 */
const ALWAYS_REMOVE =
  // eslint-disable-next-line no-control-regex -- control characters are exactly what this matches
  /[\u{E0000}-\u{E00FF}\u{E01F0}-\u{E0FFF}\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C\u200B\u200C\u2060-\u2065\u206A-\u206F\uFEFF\u180E\u00AD\u115F\u3164\uFFA0\uFFF0-\uFFF8\u{1D173}-\u{1D17A}\u{1BCA0}-\u{1BCA3}\u{13430}-\u{1343F}\uFFF9-\uFFFB\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]|\u034F|\u1160|\u17B4|\u17B5/gu;

const ZWJ = "\u200D";
const VARIATION_SELECTOR = /^[\uFE00-\uFE0F\u{E0100}-\u{E01EF}\u180B-\u180D\u180F]$/u;
const EMOJI = /^\p{Extended_Pictographic}$/u;
/** Characters that may sit between an emoji and a ZWJ inside one emoji ZWJ sequence. */
const EMOJI_TAIL = /^(?:\p{Extended_Pictographic}|\uFE0F|\p{Emoji_Modifier})$/u;
const WHITESPACE = /^\s$/u;

export interface SanitizeOptions {
  /** Maximum length in code points (default 2000). */
  readonly maxLength?: number;
}

function isBase(char: string): boolean {
  return char !== ZWJ && !VARIATION_SELECTOR.test(char) && !WHITESPACE.test(char);
}

/** Applies the context rules for ZWJ and variation selectors to an array of code points. */
function filterContext(chars: readonly string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index < chars.length; index++) {
    const char = chars[index] as string;
    const previous = kept.at(-1);
    if (char === ZWJ) {
      const next = chars[index + 1];
      const inEmojiSequence =
        previous !== undefined && EMOJI_TAIL.test(previous) && next !== undefined && EMOJI.test(next);
      if (inEmojiSequence) kept.push(char);
      continue;
    }
    if (VARIATION_SELECTOR.test(char)) {
      if (previous !== undefined && isBase(previous)) kept.push(char);
      continue;
    }
    kept.push(char);
  }
  return kept;
}

function truncate(chars: string[], maxLength: number): string[] {
  if (chars.length <= maxLength) return chars;
  return [...chars.slice(0, Math.max(0, maxLength - 1)), ELLIPSIS];
}

function pass(input: string, maxLength: number): string {
  const stripped = input.replace(ALWAYS_REMOVE, "").normalize("NFC");
  return truncate(filterContext(Array.from(stripped)), maxLength).join("");
}

/** Sanitises one string. See the module comment for the policy. */
export function sanitizeText(input: string, options: SanitizeOptions = {}): string {
  const maxLength = Math.max(1, Math.floor(options.maxLength ?? DEFAULT_MAX_LENGTH));
  let current = pass(input, maxLength);
  // Removing a character can make its neighbours composable or orphaned. Re-run until stable so
  // the result is a fixpoint (idempotence). Each pass only removes or composes, so this ends fast.
  for (let guard = 0; guard < 4; guard++) {
    const next = pass(current, maxLength);
    if (next === current) break;
    current = next;
  }
  return current;
}

/**
 * Sanitises every string (values and object keys) in a JSON-like value. Non-string scalars pass
 * through. Nesting deeper than 32 levels is cut to null so a hostile payload cannot blow the stack.
 */
export function sanitizeDeep<T>(value: T, options: SanitizeOptions = {}): T {
  return walk(value, options, 0) as T;
}

function walk(value: unknown, options: SanitizeOptions, depth: number): unknown {
  if (typeof value === "string") return sanitizeText(value, options);
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_DEPTH) return null;
  if (Array.isArray(value)) return value.map((item: unknown) => walk(item, options, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    out[sanitizeText(key, options)] = walk(item, options, depth + 1);
  }
  return out;
}

/**
 * sanitizeDeep for text that may contain a secret: strips forbidden characters without cutting,
 * replaces secrets with `redact`, and only then applies the length cap. Cutting first could split
 * a secret so that the remaining prefix no longer matches it and leaks (security review of the
 * release-review fixes). Stripping first means an invisible character inside a secret cannot hide
 * it from `redact` either.
 */
export function sanitizeRedacted<T>(value: T, redact: (text: string) => string, options: SanitizeOptions = {}): T {
  const stripped = walk(value, { maxLength: Number.POSITIVE_INFINITY }, 0);
  return walk(mapStringsDeep(stripped, redact), options, 0) as T;
}

/** Applies `map` to every string of a JSON-like value, object keys included. */
export function mapStringsDeep<T>(value: T, map: (text: string) => string): T {
  return mapStrings(value, map, 0) as T;
}

function mapStrings(value: unknown, map: (text: string) => string, depth: number): unknown {
  if (typeof value === "string") return map(value);
  if (value === null || typeof value !== "object" || depth >= MAX_DEPTH) return value;
  if (Array.isArray(value)) return value.map((item: unknown) => mapStrings(item, map, depth + 1));
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [map(key), mapStrings(item, map, depth + 1)]));
}
