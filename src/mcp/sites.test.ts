import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { registrationHost } from "../../test/support/host.js";
import { createLogger } from "../log.js";
import { registerAllDomains } from "../tools/index.js";
import { VrmError } from "../vrm/errors.js";
import { createExtrasContext, isEnabled } from "./context.js";
import { STALE_AFTER_S, checkSiteId, completeSiteIds, siteTools, suggestSiteIds, toSiteCard } from "./sites.js";
import type { VrmClient } from "../vrm/http.js";
import type { InstallationRecord } from "../vrm/endpoints/users.js";

describe("checkSiteId", () => {
  it("accepts positive integer ids as numbers or digit strings", () => {
    expect(checkSiteId("151734", undefined)).toBe(151734);
    expect(checkSiteId(42, undefined)).toBe(42);
    expect(checkSiteId("007", new Set([7]))).toBe(7);
  });

  it.each([["0"], ["-1"], ["12a"], [""], ["1.5"], [null], [undefined], [["1", "2"]], [Number.MAX_SAFE_INTEGER + 2]])(
    "refuses %j as bad_request",
    (value) => {
      expect(() => checkSiteId(value, undefined)).toThrow(
        expect.objectContaining({ code: "bad_request", what: "Invalid idSite" })
      );
    }
  );

  it("says what was wrong, cut to 40 characters", () => {
    let error: VrmError | undefined;
    try {
      checkSiteId("x".repeat(60), undefined);
    } catch (caught) {
      error = caught as VrmError;
    }
    expect(error?.why).toBe(`${`"${"x".repeat(60)}"`.slice(0, 40)} is not a positive integer site id`);
    expect(error?.hint).toBe("Use an idSite from vrm_list_installations.");
    expect(() => checkSiteId(undefined, undefined)).toThrow("null is not a positive integer site id");
  });

  it("refuses ids outside the allowlist", () => {
    expect(() => checkSiteId("8", new Set([7]))).toThrow(
      expect.objectContaining({ code: "site_not_allowed", why: "8 is not an allowed site id" })
    );
  });
});

describe("suggestSiteIds", () => {
  const sites = [
    { idSite: 300, name: "Boat House" },
    { idSite: 12, name: "Cabin" },
    { idSite: 123, name: "boathouse two" }
  ];

  it("matches digits against the start of the id, sorted by id", () => {
    expect(suggestSiteIds(sites, "", undefined)).toEqual(["12", "123", "300"]);
    expect(suggestSiteIds(sites, " 12 ", undefined)).toEqual(["12", "123"]);
    expect(suggestSiteIds(sites, "23", undefined)).toEqual([]);
  });

  it("matches other text against the name, ignoring case", () => {
    expect(suggestSiteIds(sites, "BOAT", undefined)).toEqual(["123", "300"]);
    expect(suggestSiteIds(sites, "abin", undefined)).toEqual(["12"]);
  });

  it("never suggests a site outside the allowlist (property)", () => {
    const site = fc.record({ idSite: fc.integer({ min: 1, max: 10_000 }), name: fc.string() });
    fc.assert(
      fc.property(
        fc.array(site),
        fc.string(),
        fc.uniqueArray(fc.integer({ min: 1, max: 10_000 })),
        (list, typed, ids) => {
          const allowed = new Set(ids);
          const result = suggestSiteIds(list, typed, allowed);
          for (const value of result) expect(allowed.has(Number(value))).toBe(true);
          expect(result.map(Number)).toEqual(result.map(Number).toSorted((a, b) => a - b));
          expect(result.length).toBeLessThanOrEqual(list.length);
        }
      )
    );
  });
});

const record = (fields: Partial<InstallationRecord> = {}): InstallationRecord => ({
  idSite: 7,
  name: "Cabin",
  identifier: "abc",
  timezone: "Europe/Amsterdam",
  last_timestamp: 1_800_000_000,
  num_alarms: 2,
  tags: [{ name: "demo" }],
  ...fields
});

describe("toSiteCard", () => {
  const seen = 1_800_000_000_000;

  it("adds the data age and flags it stale after 30 minutes", () => {
    expect(STALE_AFTER_S).toBe(1800);
    expect(toSiteCard(record(), seen + 1_800_999, [])).toMatchObject({ ageS: 1800, stale: false, staleAfterS: 1800 });
    expect(toSiteCard(record(), seen + 1_801_000, [])).toMatchObject({ ageS: 1801, stale: true });
  });

  it("treats unknown or future last-seen times safely", () => {
    expect(toSiteCard(record({ last_timestamp: null }), seen, [])).toMatchObject({
      lastSeen: null,
      ageS: null,
      stale: true
    });
    expect(toSiteCard(record(), seen - 60_000, [])).toMatchObject({ ageS: 0, stale: false });
  });

  it("keeps the installation fields and copies the tool list", () => {
    const tools = ["vrm_get_stats"];
    const card = toSiteCard(record(), seen, tools);
    expect(card).toEqual({
      idSite: 7,
      name: "Cabin",
      identifier: "abc",
      timezone: "Europe/Amsterdam",
      owner: null,
      accessLevel: null,
      lastSeen: "2027-01-15T09:00:00+01:00",
      activeAlarms: 2,
      tags: ["demo"],
      ageS: 0,
      stale: false,
      staleAfterS: 1800,
      tools
    });
    expect(card.tools).not.toBe(tools);
  });
});

describe("siteTools", () => {
  it("lists enabled tools taking idSite, sorted by name", () => {
    const host = registrationHost();
    registerAllDomains(host);
    host.enabled = new Set(["vrm_get_user_me", "vrm_get_stats", "vrm_get_alarm_log", "vrm_list_installations"]);
    const context = createExtrasContext(host, undefined);
    expect(isEnabled(context, "vrm_get_stats")).toBe(true);
    expect(isEnabled(context, "vrm_get_diagnostics")).toBe(false);
    expect(siteTools(context)).toEqual(["vrm_get_alarm_log", "vrm_get_stats", "vrm_list_installations"]);
    host.enabled = undefined;
    expect(siteTools(context)).toEqual([]);
  });
});

describe("completeSiteIds", () => {
  const contextFor = (vrm: VrmClient, allowed?: readonly number[]) => {
    const logs: string[] = [];
    const host = registrationHost();
    const deps = { ...host.deps, vrm, logger: createLogger({ level: "debug", sink: (line) => logs.push(line) }) };
    return { context: createExtrasContext({ ...host, deps }, allowed), logs };
  };
  const vrmReturning = (handler: (route: string) => unknown): VrmClient => ({
    demo: false,
    request: () => Promise.reject(new Error("unused")),
    getJson: (request, schema) =>
      Promise.resolve({
        route: request.route,
        status: 200,
        contentType: "application/json",
        data: schema.parse(handler(request.route)),
        asOf: 0,
        cached: false,
        stale: false
      }) as never
  });

  it("suggests the token's sites through the core, applying the allowlist again", async () => {
    const vrm = vrmReturning((route) =>
      route === "users.me"
        ? { success: true, user: { id: 22, name: "n" } }
        : { success: true, records: [record({ idSite: 7 }), record({ idSite: 70 }), record({ idSite: 8 })] }
    );
    expect(await completeSiteIds(contextFor(vrm).context, "7")).toEqual(["7", "70"]);
    expect(await completeSiteIds(contextFor(vrm, [70, 8]).context, "")).toEqual(["8", "70"]);
  });

  it("logs a VRM failure and suggests nothing; other failures propagate", async () => {
    const failing = (error: Error): VrmClient => ({
      ...vrmReturning(() => ({})),
      getJson: () => Promise.reject(error)
    });
    const { context, logs } = contextFor(failing(new VrmError("auth")));
    expect(await completeSiteIds(context, "1")).toEqual([]);
    expect(logs.join("\n")).toContain('"code":"auth"');
    await expect(completeSiteIds(contextFor(failing(new TypeError("boom"))).context, "1")).rejects.toThrow("boom");
  });
});
