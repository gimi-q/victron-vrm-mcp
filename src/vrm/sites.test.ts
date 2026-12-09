import { fc, test as propTest } from "@fast-check/vitest";
import { describe, expect, it } from "vitest";
import { VrmError } from "./errors.js";
import {
  MAX_REQUEST_DEPTH,
  MAX_RESPONSE_DEPTH,
  enforceSitePolicy,
  filterSites,
  isSiteIdKey,
  isSiteKey,
  normaliseKey,
  parseSiteId
} from "./sites.js";
import type { SiteCheck } from "./sites.js";

const POLICY = { query: ["idSite"], body: ["siteIds"], results: "none" } as const;
const base: SiteCheck = {
  route: "reports.download",
  policy: POLICY,
  pathSite: undefined,
  query: undefined,
  body: undefined,
  allowed: new Set([1, 2, 123])
};

const rejects = (check: Partial<SiteCheck>, why: RegExp, code = "site_not_allowed") => {
  try {
    enforceSitePolicy({ ...base, ...check });
    expect.unreachable();
  } catch (error) {
    expect(error).toBeInstanceOf(VrmError);
    expect((error as VrmError).code).toBe(code);
    expect((error as VrmError).message).toMatch(why);
  }
};

const nest = (leaf: unknown, levels: number): unknown => {
  let value = leaf;
  for (let i = 0; i < levels; i++) value = { wrap: value };
  return value;
};

describe("keys", () => {
  it("normalises identically for requests and responses", () => {
    expect(normaliseKey("id_Site[]")).toBe("idsite");
    expect(normaliseKey("site-ids")).toBe("siteids");
  });
  it.each([
    "idSite",
    "idSite[]",
    "siteIds",
    "site_id",
    "id-site",
    "installation_identifier",
    "installationId",
    "INSTALLATIONS"
  ])("%s is site-like", (key) => {
    expect(isSiteKey(key)).toBe(true);
  });
  it.each(["instance", "type", "attributeCodes[]", "start", "show_instance", "idUser"])(
    "%s is not site-like",
    (key) => {
      expect(isSiteKey(key)).toBe(false);
    }
  );
  it.each(["idSite", "id_site", "site_id", "siteId", "SITE-IDS", "installationId", "idInstallation", "idSites[]"])(
    "%s is a site-id key",
    (key) => {
      expect(isSiteIdKey(key)).toBe(true);
    }
  );
  it.each(["site_name", "installation_name", "site_identifier", "installations"])("%s is not a site-id key", (key) => {
    expect(isSiteIdKey(key)).toBe(false);
  });
});

describe("parseSiteId", () => {
  it.each([
    [123, 123],
    ["123", 123],
    ["0123", 123],
    ["12a", undefined],
    [-1, undefined],
    [1.5, undefined],
    ["", undefined],
    [0, undefined],
    ["0", undefined],
    [" 1", undefined],
    ["1.0", undefined],
    [Number.NaN, undefined],
    [2 ** 60, undefined],
    ["99999999999999999999", undefined],
    [null, undefined],
    [true, undefined],
    [[1], undefined],
    [{ id: 1 }, undefined]
  ])("%j -> %j", (input, expected) => {
    expect(parseSiteId(input)).toBe(expected);
  });
});

describe("enforceSitePolicy", () => {
  it("accepts allowed sites in every declared place and form", () => {
    enforceSitePolicy({ ...base, pathSite: 1, query: { idSite: "2", type: "kwh" }, body: { siteIds: [1, "0123"] } });
    enforceSitePolicy({ ...base, query: { "idSite[]": [1, 2] }, body: { site_ids: "1, 2" } });
  });

  it("rejects disallowed sites in the path, query, array query and body", () => {
    rejects({ pathSite: 3 }, /3 is not an allowed site id/);
    rejects({ query: { idSite: 3 } }, /3 is not/);
    rejects({ query: { "idSite[]": [1, 3] } }, /3 is not/);
    rejects({ query: { idSite: "1,3" } }, /"3" is not/);
    rejects({ body: { siteIds: [2, 3] } }, /3 is not/);
  });

  it.each([["12a"], [""], [-1], [1.5], [true], [null], [{ nested: 1 }]])(
    "rejects the non-id value %j under an allowlist",
    (value) => {
      rejects({ body: { siteIds: value } }, /is not an allowed site id/);
    }
  );

  it("rejects undefined inside a declared body field", () => {
    rejects({ body: { siteIds: undefined } }, /null is not an allowed site id/);
  });

  it("rejects site ids in undeclared places even without an allowlist", () => {
    rejects({ allowed: undefined, query: { siteIds: 1 } }, /query parameter "siteIds" may not carry a site id/);
    rejects({ allowed: undefined, body: { filter: { idSite: 1 } } }, /body field "idSite" may not carry a site id/);
    rejects({ allowed: undefined, body: [{ installation: 1 }] }, /body field "installation"/);
    rejects({ allowed: undefined, body: { siteIds: [{ idSite: 1 }] } }, /body field "idSite"/);
  });

  it("ignores undefined query values and non-site keys", () => {
    enforceSitePolicy({ ...base, allowed: undefined, query: { siteIds: undefined, type: "x" }, body: "text" });
    enforceSitePolicy({ ...base, query: { idSite: undefined } });
  });

  it("refuses deny routes under an allowlist, allows them without one", () => {
    const deny = { query: [], body: ["installation_identifier"], results: "deny" } as const;
    rejects({ policy: deny }, /cannot be limited to VRM_ALLOWED_SITES/);
    enforceSitePolicy({ ...base, policy: deny, allowed: undefined, body: { installation_identifier: "abc" } });
  });

  it("counts arrays toward the depth limit (no bypass by nesting arrays)", () => {
    let body: unknown = [{ idSite: 99 }];
    for (let i = 0; i < MAX_REQUEST_DEPTH; i++) body = [body];
    rejects({ allowed: undefined, body }, /nested too deeply/, "bad_request");
  });

  it("rejects a deeply nested body (bad_request) instead of skipping it", () => {
    rejects(
      { allowed: undefined, body: nest({ idSite: 99 }, MAX_REQUEST_DEPTH + 1) },
      /nested too deeply/,
      "bad_request"
    );
    rejects({ allowed: undefined, body: nest("plain", 20) }, /nested too deeply/, "bad_request");
    enforceSitePolicy({ ...base, allowed: undefined, body: nest("plain", MAX_REQUEST_DEPTH) });
  });
});

describe("filterSites", () => {
  const allowed = new Set([1, 2]);

  it("uses declared record paths: drops foreign, missing and unparseable ids", () => {
    const body = {
      success: true,
      records: [
        { idSite: 1, name: "a" },
        { idSite: 3, name: "secret" },
        { idSite: "2", name: "b" },
        { name: "no id" },
        { idSite: "2x" },
        7,
        null,
        [1]
      ]
    };
    expect(filterSites(body, allowed, ["records"])).toEqual({
      success: true,
      records: [
        { idSite: 1, name: "a" },
        { idSite: "2", name: "b" }
      ]
    });
  });

  it("follows dotted record paths and replaces a non-array with []", () => {
    expect(filterSites({ data: { list: [{ site_id: 1 }, { site_id: 5 }] } }, allowed, ["data.list"])).toEqual({
      data: { list: [{ site_id: 1 }] }
    });
    expect(filterSites({ data: { list: { site_id: 5 } } }, allowed, ["data.list"])).toEqual({ data: { list: [] } });
    expect(filterSites({ data: "x" }, allowed, ["data.list"])).toEqual({ data: "x" });
    expect(filterSites({ other: 1 }, allowed, ["data.list"])).toEqual({ other: 1 });
    expect(filterSites({ data: "x" }, allowed, ["data.x.list"])).toEqual({ data: "x" });
    expect(filterSites(null, allowed, ["records"])).toBeNull();
  });

  it("second line: drops objects anywhere whose site id is not allowed", () => {
    const body = {
      groups: [{ name: "g", installations: [{ siteId: 3 }, { site_id: 1 }, { id_site: "9" }, { idInstallation: "" }] }],
      highlight: { site_id: ["<em>1</em>", 1, "2", 3] },
      owner: { idSite: 3, email: "x" }
    };
    expect(filterSites(body, allowed)).toEqual({
      groups: [{ name: "g", installations: [{ site_id: 1 }] }],
      highlight: { site_id: [1, "2"] }
    });
  });

  it("drops the whole body when its root names a foreign site", () => {
    expect(filterSites({ idSite: 3, data: 1 }, allowed)).toBeNull();
  });

  it("drops a subtree past the depth limit instead of passing it through", () => {
    const body = { ok: 1, deep: nest([{ idSite: 1, secret: true }], MAX_RESPONSE_DEPTH + 5) };
    const out = filterSites(body, allowed);
    // Even an allowed record is dropped once it sits past the limit: nothing deep passes unchecked.
    expect(JSON.stringify(out)).not.toContain("secret");
    expect((out as { ok: number }).ok).toBe(1);
    let cursor: unknown = (out as { deep: unknown }).deep;
    let levels = 0;
    while (cursor !== null && typeof cursor === "object" && "wrap" in cursor) {
      cursor = cursor.wrap;
      levels++;
    }
    expect(levels).toBeLessThanOrEqual(MAX_RESPONSE_DEPTH);
  });

  it("keeps data at exactly the depth limit and drops it one level deeper, arrays included", () => {
    const atLimit = nest("leaf", MAX_RESPONSE_DEPTH);
    expect(filterSites(atLimit, allowed)).toEqual(atLimit);
    let arrays: unknown = [{ idSite: 3 }];
    for (let i = 0; i < MAX_RESPONSE_DEPTH + 2; i++) arrays = [arrays];
    expect(JSON.stringify(filterSites(arrays, allowed))).not.toContain('"idSite":3');
  });

  it("does not mutate its input", () => {
    const body = { records: [{ idSite: 3 }] };
    filterSites(body, allowed, ["records"]);
    expect(body.records).toHaveLength(1);
  });

  const SITE_KEYS = ["idSite", "id_site", "site_id", "siteIds", "installationId", "name", "value"];
  const json = fc.letrec((tie) => ({
    node: fc.oneof({ maxDepth: 6 }, tie("leaf"), tie("array"), tie("object")),
    leaf: fc.oneof(fc.integer({ min: -3, max: 6 }), fc.constantFrom("1", "2", "3", "0123", "12a", "", null, true, 1.5)),
    array: fc.array(tie("node"), { maxLength: 4 }),
    object: fc.dictionary(fc.constantFrom(...SITE_KEYS), tie("node"), { maxKeys: 4 })
  })).node;

  const offendingPaths = (value: unknown, path: string[] = []): string[] => {
    if (value === null || typeof value !== "object") return [];
    if (Array.isArray(value))
      return value.flatMap((item: unknown, index) => offendingPaths(item, [...path, String(index)]));
    return Object.entries(value).flatMap(([key, item]) => {
      const here = [...path, key];
      if (isSiteIdKey(key)) {
        const ids = Array.isArray(item) ? item : [item];
        const bad = ids.some((id: unknown) => parseSiteId(id) === undefined || !allowed.has(parseSiteId(id) as number));
        return bad ? [here.join(".")] : [];
      }
      return offendingPaths(item, here);
    });
  };

  propTest.prop([json], { numRuns: 500 })("no path in the output carries a site id outside the allowlist", (value) => {
    expect(offendingPaths(filterSites(value, allowed))).toEqual([]);
  });

  propTest.prop([fc.array(json, { maxLength: 5 })], { numRuns: 300 })(
    "declared record arrays keep only allowed records",
    (records) => {
      const out = filterSites({ records }, allowed, ["records"]) as { records: Record<string, unknown>[] } | null;
      if (out === null) return;
      for (const record of out.records) {
        const entry = Object.entries(record).find(([key]) => isSiteIdKey(key));
        expect(entry).toBeDefined();
        expect(allowed.has(parseSiteId(entry?.[1]) as number)).toBe(true);
      }
    }
  );
});
