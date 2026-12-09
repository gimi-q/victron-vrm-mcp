/**
 * Resume cursors for fleet runs.
 *
 * A fleet run walks the whole installation list in idSite order, a list that only changes when a
 * site is added or removed. Which of those sites a pass reads (the alarmed sites shown, the sites
 * the bulk SoC search missed) is decided again on every call, so a resume still works after the
 * alarm set or the bulk search changed. When a run stops early (time budget, rate limit) it hands
 * back a cursor with three parts:
 * - next: the index of the first site never attempted;
 * - gaps: indices below `next` that were in flight when the run stopped (at most one per worker);
 * - done: how many pass sites were finished (read or failed) so far.
 * A resumed run does the gaps first, then continues at `next`, so each site is read at most once
 * across all pages. Sites that left the pass are skipped; sites that joined it below `next` are
 * not read and not counted in done (see planPass in pool.ts).
 *
 * The cursor also carries the tool kind and a fingerprint of the installation list. A cursor from
 * another tool, or from a fleet that has changed since (a site added or removed), is refused
 * instead of silently skipping or repeating sites.
 *
 * Wire form (plain text, so a client can log it): v1:<kind>:<fingerprint>:<next>:<done>:<gap,gap,...>
 * Runtime-agnostic: no Node imports.
 */
import { VrmError } from "../vrm/errors.js";

/** Most workers a run may use; also the most gaps a cursor can carry. */
export const MAX_CONCURRENCY = 8;

export interface FleetCursor {
  readonly next: number;
  readonly gaps: readonly number[];
  readonly done: number;
}

export const START: FleetCursor = { next: 0, gaps: [], done: 0 };

/** 32-bit FNV-1a over the site ids in order, as 8 hex digits. */
export function fingerprint(siteIds: readonly number[]): string {
  let hash = 0x811c9dc5;
  for (const char of siteIds.join(",")) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, "0");
}

export function encodeCursor(kind: string, siteIds: readonly number[], cursor: FleetCursor): string {
  return `v1:${kind}:${fingerprint(siteIds)}:${cursor.next}:${cursor.done}:${cursor.gaps.join(",")}`;
}

const WIRE = /^v1:([a-z_]+):([0-9a-f]{8}):(\d{1,7}):(\d{1,7}):((?:\d{1,7})(?:,\d{1,7})*)?$/;

function refused(why: string): VrmError {
  return new VrmError("bad_request", {
    what: "The cursor cannot be used",
    why,
    hint: "Start again without cursor; pass a cursor only to the tool that returned it, unchanged."
  });
}

/** Decodes and checks a cursor against the current fleet. Throws bad_request when it does not fit. */
export function decodeCursor(text: string, kind: string, siteIds: readonly number[]): FleetCursor {
  const match = WIRE.exec(text);
  if (match === null) throw refused("it is not a cursor returned by this server");
  const [, cursorKind, print, nextText, doneText, gapText] = match as unknown as [
    string,
    string,
    string,
    string,
    string,
    string?
  ];
  if (cursorKind !== kind) throw refused(`it belongs to another tool (${cursorKind})`);
  if (print !== fingerprint(siteIds)) throw refused("the list of sites changed since it was issued");
  const next = Number(nextText);
  const done = Number(doneText);
  const gaps = gapText === undefined ? [] : gapText.split(",").map(Number);
  const ascending = gaps.every((gap, index) => index === 0 || gap > (gaps[index - 1] as number));
  const fits = next <= siteIds.length && done <= next - gaps.length && gaps.length <= MAX_CONCURRENCY;
  if (!fits || !ascending || gaps.some((gap) => gap >= next)) {
    throw refused("its positions do not fit the list of sites");
  }
  return { next, gaps, done };
}

/** True when every position of a list of `total` sites has been walked. */
export function isComplete(cursor: FleetCursor, total: number): boolean {
  return cursor.gaps.length === 0 && cursor.next >= total;
}
