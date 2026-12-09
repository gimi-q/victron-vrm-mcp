/**
 * Personal-data helpers for DTOs (ADR-005). Emails and names of people are masked unless the
 * operator sets VRM_EXPOSE_PII=1. Runtime-agnostic: no Node imports.
 */

/** "demo@victronenergy.com" -> "d***@victronenergy.com". Non-emails become "***". */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf("@");
  if (at < 1 || at === email.length - 1) return "***";
  return `${email.slice(0, 1)}***${email.slice(at)}`;
}

/** Applies maskEmail unless PII is exposed; null stays null. */
export function emailOrMasked(email: string | null | undefined, exposePii: boolean): string | null {
  if (email === null || email === undefined || email === "") return null;
  return exposePii ? email : maskEmail(email);
}

/**
 * "Jane van Doe" -> "J*** v*** D***": the first character of each word, so a reader can still tell
 * two people apart without learning their names. Blank input becomes "***".
 */
export function maskName(name: string): string {
  const words = name.split(/\s/).filter((word) => word !== "");
  if (words.length === 0) return "***";
  return words.map((word) => `${Array.from(word)[0] as string}***`).join(" ");
}

/** Applies maskName unless PII is exposed; null, undefined and "" become null. */
export function nameOrMasked(name: string | null | undefined, exposePii: boolean): string | null {
  if (name === null || name === undefined || name.trim() === "") return null;
  return exposePii ? name : maskName(name);
}

/** Free text written by another person (an invite message): withheld unless PII is exposed. */
export function textOrWithheld(text: string | null | undefined, exposePii: boolean): string | null {
  return exposePii && typeof text === "string" && text !== "" ? text : null;
}
