import { describe, expect, it } from "vitest";
import { VrmError } from "./errors.js";
import { PARAM_KINDS, ROUTES, WIDGETS, buildPath, buildQuery, getRoute, placeholders } from "./routes.js";

const badRequest = (fn: () => unknown, message: RegExp) => {
  try {
    fn();
    expect.unreachable();
  } catch (error) {
    expect(error).toBeInstanceOf(VrmError);
    expect((error as VrmError).code).toBe("bad_request");
    expect((error as VrmError).message).toMatch(message);
  }
};

describe("buildPath", () => {
  it("expands id parameters", () => {
    expect(buildPath("installations.stats", { idSite: 151734 })).toBe("/installations/151734/stats");
    expect(buildPath("users.installations", { idUser: "22" })).toBe("/users/22/installations");
    expect(buildPath("users.me")).toBe("/users/me");
  });

  it("rejects path traversal in idSite (regression)", () => {
    badRequest(
      () => buildPath("installations.stats", { idSite: "1/../../x" }),
      /idSite.*positive integer id, got "1\/\.\.\/\.\.\/x"/
    );
  });

  it.each(["0", "-1", "1.5", "01", "abc", " 1", "1 ", "1%2F2", "", "12345678901234567", "9007199254740993"])(
    "rejects idSite %j",
    (value) => {
      badRequest(() => buildPath("installations.stats", { idSite: value }), /Invalid path parameter idSite/);
    }
  );

  it("rejects numbers that are not safe positive integers", () => {
    badRequest(() => buildPath("installations.stats", { idSite: 0 }), /idSite/);
    badRequest(() => buildPath("installations.stats", { idSite: 1.5 }), /idSite/);
    badRequest(() => buildPath("installations.stats", { idSite: Number.NaN }), /idSite/);
  });

  it("truncates echoed values", () => {
    badRequest(() => buildPath("installations.stats", { idSite: "x".repeat(500) }), /got "x{39}$/);
  });

  it("accepts only allowlisted widget names", () => {
    expect(buildPath("installations.widget", { idSite: 1, widget: "BatterySummary" })).toBe(
      "/installations/1/widgets/BatterySummary"
    );
    badRequest(
      () => buildPath("installations.widget", { idSite: 1, widget: "Graph/../../users/me" }),
      /widget.*not an allowed value/
    );
    badRequest(() => buildPath("installations.widget", { idSite: 1, widget: "MeteorologicalSensor" }), /widget/);
  });

  it("rejects missing and extra parameters", () => {
    badRequest(() => buildPath("installations.stats"), /idSite.*missing/);
    badRequest(() => buildPath("users.me", { idSite: 1 }), /idSite.*not a parameter of this route/);
  });
});

describe("route table invariants", () => {
  it("gives every placeholder a parameter kind", () => {
    for (const def of Object.values(ROUTES)) {
      for (const name of placeholders(def.path)) expect(PARAM_KINDS[name], `${def.path} uses {${name}}`).toBeDefined();
    }
  });

  it("has only read-only POST routes outside the write routes", () => {
    const posts = Object.entries(ROUTES)
      .filter(([, def]) => def.method === "POST" && def.write !== true)
      .map(([id]) => id);
    expect(posts).toEqual(["users.getSiteId", "reports.productionReport", "reports.alarmsReport"]);
  });

  it("caches only GET routes", () => {
    for (const def of Object.values(ROUTES)) if (def.method !== "GET") expect(def.ttlMs).toBe(0);
  });

  it("marks exactly the write.* routes as writes: never GET, never cached, one site in the path only (ADR-012)", () => {
    const writes = Object.entries(ROUTES).filter(([, def]) => def.write === true);
    expect(writes.map(([id]) => id)).toEqual(Object.keys(ROUTES).filter((id) => id.startsWith("write.")));
    expect(writes.map(([id, def]) => `${def.method} ${def.path} ${id}`)).toEqual([
      "POST /installations/{idSite}/clear-alarm write.clearAlarm",
      "POST /installations/{idSite}/alarms write.alarmRuleAdd",
      "PUT /installations/{idSite}/alarms write.alarmRuleEdit",
      "DELETE /installations/{idSite}/alarms write.alarmRuleDelete",
      "PUT /installations/{idSite}/tags write.tagAdd",
      "DELETE /installations/{idSite}/tags write.tagRemove",
      "POST /installations/{idSite}/favorite write.favorite",
      "POST /installations/{idSite}/reset-forecasts write.resetForecasts",
      "POST /installations/{idSite}/settings write.settings",
      "POST /installations/{idSite}/dynamic-ess-settings write.dessSettings"
    ]);
    for (const [id, def] of writes) {
      expect(def.host, id).toBe("api");
      expect(def.ttlMs, id).toBe(0);
      expect(placeholders(def.path), id).toEqual(["idSite"]);
      expect(def.sites, id).toEqual({ query: [], body: [], results: "none" });
    }
    for (const def of Object.values(ROUTES)) if (def.write !== true) expect(["GET", "POST"]).toContain(def.method);
  });

  it("lists 23 widgets", () => {
    expect(WIDGETS).toHaveLength(23);
  });
});

describe("getRoute", () => {
  it("finds known routes and ignores prototype keys", () => {
    expect(getRoute("users.me")?.path).toBe("/users/me");
    expect(getRoute("nope")).toBeUndefined();
    expect(getRoute("toString")).toBeUndefined();
  });
});

describe("buildQuery", () => {
  it("encodes scalars, repeats arrays and skips undefined", () => {
    expect(
      buildQuery({ type: "venus", start: 1, show_instance: true, "attributeCodes[]": ["Pdc", "bs"], skip: undefined })
    ).toBe("type=venus&start=1&show_instance=true&attributeCodes%5B%5D=Pdc&attributeCodes%5B%5D=bs");
    expect(buildQuery()).toBe("");
    expect(buildQuery({ q: "a b&c=d" })).toBe("q=a+b%26c%3Dd");
  });
});
