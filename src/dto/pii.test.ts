import { describe, expect, it } from "vitest";
import { fc } from "@fast-check/vitest";
import { emailOrMasked, maskEmail, maskName, nameOrMasked, textOrWithheld } from "./pii.js";

describe("maskEmail", () => {
  it.each([
    ["demo@victronenergy.com", "d***@victronenergy.com"],
    ["a@b.c", "a***@b.c"],
    ["first.last+tag@example.org", "f***@example.org"],
    ["odd@name@example.org", "o***@example.org"],
    ["no-at-sign", "***"],
    ["@example.org", "***"],
    ["user@", "***"],
    ["", "***"]
  ])("%s -> %s", (input, output) => {
    expect(maskEmail(input)).toBe(output);
  });
});

describe("emailOrMasked", () => {
  it("masks by default and exposes on request", () => {
    expect(emailOrMasked("demo@victronenergy.com", false)).toBe("d***@victronenergy.com");
    expect(emailOrMasked("demo@victronenergy.com", true)).toBe("demo@victronenergy.com");
  });
  it.each([null, undefined, ""])("maps %j to null", (value) => {
    expect(emailOrMasked(value, false)).toBeNull();
    expect(emailOrMasked(value, true)).toBeNull();
  });
});

describe("maskName", () => {
  it.each([
    ["Andrew", "A***"],
    ["Jane van Doe", "J*** v*** D***"],
    ["  spaced   out  ", "s*** o***"],
    ["\u00c9lodie", "\u00c9***"],
    ["\u{1F600}x", "\u{1F600}***"],
    ["", "***"],
    ["   ", "***"]
  ])("%j -> %j", (input, output) => {
    expect(maskName(input)).toBe(output);
  });

  it("never returns the input for a multi-letter name", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 2 }).filter((s) => /\S{2}/.test(s) && !s.includes("*")),
        (name) => {
          const masked = maskName(name);
          expect(masked).not.toBe(name.trim());
          expect(masked).toMatch(/\*\*\*$/);
        }
      )
    );
  });
});

describe("nameOrMasked", () => {
  it("masks by default and exposes on request", () => {
    expect(nameOrMasked("Jane Doe", false)).toBe("J*** D***");
    expect(nameOrMasked("Jane Doe", true)).toBe("Jane Doe");
  });
  it.each([null, undefined, "", "  "])("maps %j to null", (value) => {
    expect(nameOrMasked(value, false)).toBeNull();
    expect(nameOrMasked(value, true)).toBeNull();
  });
});

describe("textOrWithheld", () => {
  it("withholds free text unless PII is exposed", () => {
    expect(textOrWithheld("Welcome, call me on 0612345678", false)).toBeNull();
    expect(textOrWithheld("Welcome", true)).toBe("Welcome");
  });
  it.each([null, undefined, ""])("maps %j to null", (value) => {
    expect(textOrWithheld(value, true)).toBeNull();
  });
});
