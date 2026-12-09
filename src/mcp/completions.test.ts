import { describe, expect, it } from "vitest";
import { registrationHost } from "../../test/support/host.js";
import { PRESETS } from "../time.js";
import { STATS_TYPES } from "../vrm/endpoints/stats.js";
import { REPORT_STATS_TYPES, completeEnum, intArg, presetArg, siteIdArg, statsTypeArg } from "./completions.js";
import { createExtrasContext } from "./context.js";

describe("completeEnum", () => {
  it("returns the values that start with the typed text, ignoring case and spaces, in list order", () => {
    const complete = completeEnum(PRESETS);
    expect(complete("")).toEqual([...PRESETS]);
    expect(complete(" LAST ")).toEqual(["last7d", "lastMonth"]);
    expect(complete("lastm")).toEqual([]);
    expect(complete("x")).toEqual([]);
  });
});

describe("argument schemas", () => {
  it("offers every stats type except custom, which needs attribute codes", () => {
    expect(REPORT_STATS_TYPES).toEqual(STATS_TYPES.filter((type) => type !== "custom"));
    expect(REPORT_STATS_TYPES).not.toContain("custom");
    expect(statsTypeArg("t").safeParse("kwh").success).toBe(true);
    expect(statsTypeArg("t").safeParse("custom").success).toBe(false);
    expect(statsTypeArg("t").safeParse(undefined).success).toBe(true);
    expect(presetArg("p").safeParse("lastMonth").success).toBe(true);
    expect(presetArg("p").safeParse("lastYear").success).toBe(false);
  });

  it("accepts whole numbers in range only, as strings", () => {
    const days = intArg(1, 31, "Days");
    expect(days.description).toBe("Days");
    for (const ok of ["1", "31", "07", undefined]) expect(days.safeParse(ok).success, String(ok)).toBe(true);
    for (const bad of ["0", "32", "1.5", "-1", "", "abc", "1234567"]) {
      expect(days.safeParse(bad).success, bad).toBe(false);
    }
    expect(days.safeParse("0").error?.issues[0]?.message).toBe("must be between 1 and 31");
    expect(days.safeParse("x").error?.issues[0]?.message).toBe("must be a whole number");
  });

  it("builds a fresh site id schema per call, accepting 1 to 15 digits", () => {
    const context = createExtrasContext(registrationHost(), undefined);
    const site = siteIdArg(context);
    expect(siteIdArg(context)).not.toBe(site);
    expect(site.description).toBe("Site id (idSite) from vrm_list_installations");
    expect(site.safeParse("123456789012345").success).toBe(true);
    expect(site.safeParse("1234567890123456").success).toBe(false);
    expect(site.safeParse("12a").error?.issues[0]?.message).toBe("must be a positive integer site id");
  });
});
