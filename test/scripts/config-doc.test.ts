import { describe, expect, it } from "vitest";
import { GROUPS, REFERENCE, RULES } from "../../scripts/config-reference.js";
import { document, renderConfiguration } from "../../scripts/config-doc.js";
import { DEFAULT_TOOLSETS, TOOLSET_NAMES } from "../../src/toolsets.js";
import type { Reference } from "../../scripts/config-reference.js";
import type { EnvVar } from "../../scripts/lib/env-schema.js";

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("expected an error");
}

const ref = (extra: Partial<Reference> = {}): Reference => ({ group: "VRM access", description: "Desc.", ...extra });

describe("document", () => {
  it("derives values and default text per kind", () => {
    const variables: EnvVar[] = [
      { name: "ON", kind: "flag", defaultValue: true },
      { name: "OFF", kind: "flag", defaultValue: false },
      { name: "N", kind: "integer", min: 1, max: 9, defaultValue: 5 },
      { name: "E", kind: "enum", values: ["a", "b"], defaultValue: "a" },
      { name: "S", kind: "secret" },
      { name: "C", kind: "custom" }
    ];
    const reference = {
      ON: ref(),
      OFF: ref(),
      N: ref(),
      E: ref(),
      S: ref(),
      C: ref({ values: "anything", defaultText: "unset (all)" })
    };
    expect(
      document(variables, reference).map((entry) => [entry.variable.name, entry.values, entry.defaultText])
    ).toEqual([
      ["ON", "on/off (see below)", "on"],
      ["OFF", "on/off (see below)", "off"],
      ["N", "integer 1 to 9", "`5`"],
      ["E", "`a`, `b`", "`a`"],
      ["S", 'secret string, no whitespace, `"` or `\\`', "unset"],
      ["C", "anything", "unset (all)"]
    ]);
  });

  it("lists every variable missing from either side, before anything else", () => {
    const variables: EnvVar[] = [
      { name: "MISSING", kind: "secret" },
      { name: "OTHER_MISSING", kind: "custom" },
      { name: "DERIVED", kind: "flag", defaultValue: true }
    ];
    const reference = { DERIVED: ref({ values: "x", defaultText: "y" }), EXTRA: ref() };
    expect(messageOf(() => document(variables, reference))).toBe(
      [
        "MISSING has no entry in scripts/config-reference.ts",
        "OTHER_MISSING has no entry in scripts/config-reference.ts",
        "EXTRA is documented but not in the schema"
      ].join("; ")
    );
    expect(messageOf(() => document([], { EXTRA: ref() }))).toBe("EXTRA is documented but not in the schema");
    expect(messageOf(() => document([{ name: "M", kind: "secret" }], {}))).toBe(
      "M has no entry in scripts/config-reference.ts"
    );
  });

  it("lists every reference entry that does not fit its variable", () => {
    const variables: EnvVar[] = [
      { name: "CUSTOM", kind: "custom" },
      { name: "HALF", kind: "custom" },
      { name: "HALF_DEFAULT", kind: "custom" },
      { name: "OK", kind: "custom" },
      { name: "DERIVED", kind: "flag", defaultValue: true }
    ];
    const reference = {
      CUSTOM: ref(),
      HALF: ref({ values: "x" }),
      HALF_DEFAULT: ref({ defaultText: "y" }),
      OK: ref({ values: "x", defaultText: "y" }),
      DERIVED: ref({ values: "x", defaultText: "y" })
    };
    expect(messageOf(() => document(variables, reference))).toBe(
      [
        "CUSTOM is built without a standard helper: give values and defaultText in the reference",
        "HALF is built without a standard helper: give values and defaultText in the reference",
        "HALF_DEFAULT is built without a standard helper: give values and defaultText in the reference",
        "DERIVED: values and default come from the schema; remove them from the reference"
      ].join("; ")
    );
  });

  it("a derived variable may not carry even one override", () => {
    expect(() => document([{ name: "D", kind: "secret" }], { D: ref({ defaultText: "y" }) })).toThrow(
      "D: values and default come from the schema"
    );
    expect(() => document([{ name: "D", kind: "secret" }], { D: ref({ values: "x" }) })).toThrow(
      "D: values and default come from the schema"
    );
  });
});

describe("renderConfiguration", () => {
  it("renders groups in order, skips empty groups and lists toolsets and rules", () => {
    const [first] = document([{ name: "X_TOKEN", kind: "secret" }], {
      X_TOKEN: ref({ group: "Logging", description: "A | B" })
    });
    const text = renderConfiguration({
      documented: first === undefined ? [] : [first],
      trueWords: ["1", "on"],
      falseWords: ["0", "off"]
    });
    expect(text).toContain("accept `1`, `on` for on and `0`, `off` for off");
    expect(text).toContain("## Logging\n\n| Variable | Values | Default | Description |");
    expect(text).toContain('| `X_TOKEN` | secret string, no whitespace, `"` or `\\` | unset | A \\| B |');
    for (const group of GROUPS.filter((name) => name !== "Logging")) expect(text).not.toContain(`## ${group}\n`);
    for (const name of TOOLSET_NAMES) expect(text).toContain(`| \`${name}\` |`);
    expect(text).toContain("| `core` | yes | no |");
    expect(text).toContain("| `widgets` | no | yes |");
    for (const rule of RULES) expect(text).toContain(`- ${rule}`);
    expect(text.endsWith("\n")).toBe(true);
    expect(text).toMatchSnapshot();
  });
});

describe("the reference", () => {
  it("states the real toolset default", () => {
    expect(REFERENCE.VRM_TOOLSETS?.defaultText).toBe(`\`${DEFAULT_TOOLSETS.join(",")}\``);
  });
});
