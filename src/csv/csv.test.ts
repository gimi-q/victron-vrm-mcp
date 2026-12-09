import { fc, test as propTest } from "@fast-check/vitest";
import { describe, expect, it } from "vitest";
import { DELIMITERS, detectDelimiter, readCsv, writeCsv } from "./csv.js";
import type { Delimiter } from "./csv.js";

const rows = (text: string, delimiter: Delimiter = ",") => {
  const result = readCsv(text, delimiter);
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

describe("readCsv", () => {
  it("splits records on \\n, \\r\\n and \\r and ignores a final line break", () => {
    expect(rows("a,b\nc,d\r\ne,f\rg,h\n")).toEqual([
      ["a", "b"],
      ["c", "d"],
      ["e", "f"],
      ["g", "h"]
    ]);
  });

  it("keeps empty fields, including leading and trailing ones", () => {
    expect(rows(",a,,\n,")).toEqual([
      ["", "a", "", ""],
      ["", ""]
    ]);
  });

  it("skips blank lines but keeps a record holding one empty quoted field", () => {
    expect(rows('a\n\n\r\n\nb\n""\n')).toEqual([["a"], ["b"], [""]]);
  });

  it("reads quoted fields with delimiters, line breaks and doubled quotes", () => {
    expect(rows('"a,b","line1\nline2","say ""hi""",""\n')).toEqual([["a,b", "line1\nline2", 'say "hi"', ""]]);
  });

  it("treats a quote inside an unquoted field as data", () => {
    expect(rows('5" screen,x"y"\n')).toEqual([['5" screen', 'x"y"']]);
  });

  it("appends text after a closing quote to the same field (lenient)", () => {
    expect(rows('"ab"cd,e')).toEqual([["abcd", "e"]]);
  });

  it("ignores a leading byte order mark", () => {
    expect(rows("\uFEFFtimestamp,a\n1,2")).toEqual([
      ["timestamp", "a"],
      ["1", "2"]
    ]);
  });

  it("uses the delimiter it is given", () => {
    expect(rows("a;b,c\n1;2,5", ";")).toEqual([
      ["a", "b,c"],
      ["1", "2,5"]
    ]);
    expect(rows("a\tb\n", "\t")).toEqual([["a", "b"]]);
  });

  it("returns no records for empty input", () => {
    expect(rows("")).toEqual([]);
    expect(rows("\n\r\n")).toEqual([]);
  });

  it("reports an unterminated quote with the line it opened on", () => {
    expect(readCsv('a,b\nc,"open\nstill open\r\nand more')).toEqual({
      ok: false,
      error: { code: "unterminated_quote", message: "a quoted field opened on line 2 is never closed", line: 2 }
    });
    expect(readCsv('x\r"y')).toMatchObject({ ok: false, error: { line: 2 } });
    expect(readCsv('x\r\n\r\n"y')).toMatchObject({ ok: false, error: { line: 3 } });
  });

  it("counts lines inside quoted fields for later errors", () => {
    expect(readCsv('"a\nb\rc\r\nd"\n"')).toMatchObject({ ok: false, error: { line: 5 } });
  });
});

describe("detectDelimiter", () => {
  it("picks the most frequent candidate on the first line, outside quotes", () => {
    expect(detectDelimiter("a,b,c\n1;2;3;4;5")).toBe(",");
    expect(detectDelimiter("a;b;c\n1,2")).toBe(";");
    expect(detectDelimiter('"x;y;z",b,c;d')).toBe(",");
    expect(detectDelimiter("a\tb\tc;d")).toBe("\t");
    expect(detectDelimiter("\uFEFFa;b\r\n,,,,")).toBe(";");
  });

  it("falls back to a comma on ties and when there is no candidate", () => {
    expect(detectDelimiter("single")).toBe(",");
    expect(detectDelimiter("a,b;c")).toBe(",");
    expect(detectDelimiter("a;b\tc")).toBe(";");
    expect(detectDelimiter("")).toBe(",");
  });
});

describe("writeCsv", () => {
  it("quotes only the fields that need it", () => {
    expect(writeCsv([["plain", "a,b", 'q"', "l\nb", "c\rr", "\uFEFFbom", ""], [""]])).toBe(
      'plain,"a,b","q""","l\nb","c\rr","\uFEFFbom",\n""'
    );
  });

  it("quotes for the delimiter in use and drops records with no fields", () => {
    expect(writeCsv([["a;b", "c,d"], []], ";")).toBe('"a;b";c,d');
  });
});

const delimiter = fc.constantFrom(...DELIMITERS);
const field = fc.oneof(
  fc.string(),
  fc.string({ unit: fc.constantFrom(",", ";", "\t", '"', "\n", "\r", " ", "a", "1", "\uFEFF") })
);
const table = fc.array(fc.array(field, { minLength: 1, maxLength: 6 }), { maxLength: 8 });

describe("CSV properties", () => {
  propTest.prop([table, delimiter], { numRuns: 500 })("readCsv(writeCsv(rows)) returns the rows", (data, sep) => {
    expect(readCsv(writeCsv(data, sep), sep)).toEqual({ ok: true, value: data });
  });

  propTest.prop([fc.string(), delimiter], { numRuns: 500 })("never throws on arbitrary input", (text, sep) => {
    const result = readCsv(text, sep);
    if (result.ok) expect(result.value.every((record) => record.length > 0)).toBe(true);
    else expect(result.error.code).toBe("unterminated_quote");
    expect(DELIMITERS).toContain(detectDelimiter(text));
  });

  propTest.prop([
    fc.array(fc.array(fc.stringMatching(/^[a-z0-9 .]*$/), { minLength: 3, maxLength: 3 }), { maxLength: 10 })
  ])("keeps the column count of rectangular tables", (data) => {
    const result = readCsv(writeCsv(data));
    expect(result.ok && result.value.every((record) => record.length === 3)).toBe(true);
  });
});
