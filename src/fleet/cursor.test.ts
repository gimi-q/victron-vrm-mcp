import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isVrmError } from "../vrm/errors.js";
import { MAX_CONCURRENCY, START, decodeCursor, encodeCursor, fingerprint, isComplete } from "./cursor.js";
import type { FleetCursor } from "./cursor.js";

const FLEET = [101, 102, 103, 104, 105, 106, 107, 108, 109, 110];

function refusal(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    if (isVrmError(error) && error.code === "bad_request") return error.why ?? "";
    throw error;
  }
  throw new Error("expected a refusal");
}

/**
 * A valid cursor for a fleet of `total`: next in 0..total, up to 8 ascending gaps below next, and a
 * done count no larger than the finished positions.
 */
const cursorFor = (total: number) =>
  fc.integer({ min: 0, max: total }).chain((next) =>
    fc
      .uniqueArray(fc.integer({ min: 0, max: Math.max(0, next - 1) }), { maxLength: Math.min(next, MAX_CONCURRENCY) })
      .map((gaps) => gaps.filter((gap) => gap < next).toSorted((a, b) => a - b))
      .chain((gaps) =>
        fc.integer({ min: 0, max: next - gaps.length }).map((done): FleetCursor => ({ next, gaps, done }))
      )
  );

describe("fingerprint", () => {
  it("is 32-bit FNV-1a over the comma-joined ids, as 8 hex digits", () => {
    // FNV-1a("") is the offset basis; FNV-1a("a") is a published test vector.
    expect(fingerprint([])).toBe("811c9dc5");
    expect(fingerprint([1, 2])).toBe(fingerprint([1, 2]));
    expect(fingerprint([1, 2])).not.toBe(fingerprint([2, 1]));
    expect(fingerprint([12])).not.toBe(fingerprint([1, 2]));
    expect(fingerprint([1])).toMatch(/^[0-9a-f]{8}$/);
  });

  it("matches the FNV-1a reference value for a known input", () => {
    // FNV-1a 32 of "1" is 0x340ca71c.
    expect(fingerprint([1])).toBe("340ca71c");
    // A value whose hash has a leading zero nibble is still 8 digits.
    const ids = Array.from({ length: 400 }, (_, index) => index);
    const short = ids.map((id) => fingerprint([id])).find((print) => print.startsWith("0"));
    expect(short).toMatch(/^0[0-9a-f]{7}$/);
  });
});

describe("encodeCursor / decodeCursor", () => {
  it("writes a readable wire form", () => {
    expect(encodeCursor("soc", FLEET, { next: 6, gaps: [2, 4], done: 3 })).toBe(`v1:soc:${fingerprint(FLEET)}:6:3:2,4`);
    expect(encodeCursor("soc", FLEET, { next: 3, gaps: [], done: 0 })).toBe(`v1:soc:${fingerprint(FLEET)}:3:0:`);
  });

  it("round-trips every valid cursor (property)", () => {
    fc.assert(
      fc.property(
        fc
          .uniqueArray(fc.integer({ min: 1, max: 1e9 }), { maxLength: 60 })
          .chain((ids) => cursorFor(ids.length).map((cursor) => ({ ids, cursor }))),
        ({ ids, cursor }) => {
          expect(decodeCursor(encodeCursor("alarms", ids, cursor), "alarms", ids)).toEqual(cursor);
        }
      )
    );
  });

  it("refuses text that is not a cursor", () => {
    for (const text of [
      "",
      "v2:soc:00000000:1:0:",
      "v1:soc:xyz:1:0:",
      "v1:SOC:" + fingerprint(FLEET) + ":1:0:",
      "v1:soc::1:0:",
      // The wire form before done was added.
      `v1:soc:${fingerprint(FLEET)}:1:`
    ]) {
      expect(refusal(() => decodeCursor(text, "soc", FLEET))).toBe("it is not a cursor returned by this server");
    }
    expect(refusal(() => decodeCursor(`v1:soc:${fingerprint(FLEET)}:1:0:,`, "soc", FLEET))).toContain("not a cursor");
    expect(refusal(() => decodeCursor(`v1:soc:${fingerprint(FLEET)}:12345678:0:`, "soc", FLEET))).toContain(
      "not a cursor"
    );
    expect(refusal(() => decodeCursor(`v1:soc:${fingerprint(FLEET)}:1:12345678:`, "soc", FLEET))).toContain(
      "not a cursor"
    );
  });

  it("refuses a cursor of another tool", () => {
    const text = encodeCursor("alarms", FLEET, { next: 2, gaps: [], done: 2 });
    expect(refusal(() => decodeCursor(text, "soc", FLEET))).toBe("it belongs to another tool (alarms)");
  });

  it("refuses a cursor once the fleet has changed", () => {
    const text = encodeCursor("soc", FLEET, { next: 2, gaps: [], done: 2 });
    expect(refusal(() => decodeCursor(text, "soc", [...FLEET, 111]))).toBe(
      "the list of sites changed since it was issued"
    );
  });

  it("refuses positions that do not fit the fleet", () => {
    const print = fingerprint(FLEET);
    const bad = [
      `v1:soc:${print}:11:0:`, // next past the end
      `v1:soc:${print}:5:0:3,2`, // gaps out of order
      `v1:soc:${print}:5:0:2,2`, // duplicate gap
      `v1:soc:${print}:5:0:5`, // gap not below next
      `v1:soc:${print}:10:0:0,1,2,3,4,5,6,7,8`, // more gaps than workers
      `v1:soc:${print}:5:5:2`, // more done than finished positions
      `v1:soc:${print}:5:6:` // more done than positions below next
    ];
    for (const text of bad) {
      expect(refusal(() => decodeCursor(text, "soc", FLEET))).toBe("its positions do not fit the list of sites");
    }
    // The boundaries themselves are accepted.
    expect(decodeCursor(`v1:soc:${print}:10:10:`, "soc", FLEET)).toEqual({ next: 10, gaps: [], done: 10 });
    expect(decodeCursor(`v1:soc:${print}:5:4:2`, "soc", FLEET)).toEqual({ next: 5, gaps: [2], done: 4 });
    expect(decodeCursor(`v1:soc:${print}:9:1:0,1,2,3,4,5,6,8`, "soc", FLEET).gaps).toHaveLength(8);
  });

  it("tells the caller how to recover", () => {
    try {
      decodeCursor("nope", "soc", FLEET);
    } catch (error) {
      expect(isVrmError(error) && error.what).toBe("The cursor cannot be used");
      expect(isVrmError(error) && error.hint).toContain("Start again without cursor");
    }
  });
});

describe("isComplete", () => {
  it("detects the end of the list", () => {
    expect(START).toEqual({ next: 0, gaps: [], done: 0 });
    expect(isComplete({ next: 10, gaps: [], done: 3 }, 10)).toBe(true);
    expect(isComplete({ next: 10, gaps: [4], done: 3 }, 10)).toBe(false);
    expect(isComplete({ next: 9, gaps: [], done: 3 }, 10)).toBe(false);
    expect(isComplete(START, 0)).toBe(true);
  });
});
