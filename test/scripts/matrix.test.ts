import { describe, expect, it } from "vitest";
import {
  WRITE_REASON,
  buildMatrix,
  endpointMatches,
  isReadOperation,
  operationKey,
  tally
} from "../../scripts/lib/matrix.js";
import type { MatrixInput, MatrixRow } from "../../scripts/lib/matrix.js";
import type { ApiName, HttpMethod, SpecOperation } from "../../scripts/lib/openapi.js";
import type { Endpoint } from "../../scripts/lib/tool-routes.js";

const op = (method: HttpMethod, path: string, api: ApiName = "vrm"): SpecOperation => ({
  api,
  method,
  path,
  operationId: undefined,
  summary: `${method} ${path}`,
  deprecated: false
});
const ep = (method: string, path: string, host: Endpoint["host"] = "api"): Endpoint => ({ host, method, path });

const input = (overrides: Partial<MatrixInput>): MatrixInput => ({
  operations: [],
  usage: new Map(),
  routes: [],
  writes: [],
  policy: {},
  ...overrides
});

describe("operationKey", () => {
  it("is api, method and path", () => {
    expect(operationKey(op("GET", "/users/me", "reports"))).toBe("reports GET /users/me");
  });
});

describe("endpointMatches", () => {
  const stats = op("GET", "/installations/{idSite}/stats");

  it("matches the same host, method and path template", () => {
    expect(endpointMatches(ep("GET", "/installations/{}/stats"), stats)).toBe(true);
    expect(endpointMatches(ep("GET", "/installations/{idSite}/stats"), stats)).toBe(true);
  });

  it("maps the vrm spec to the api host and the reports spec to the reports host", () => {
    expect(endpointMatches(ep("GET", "/installations/{}/stats", "reports"), stats)).toBe(false);
    expect(endpointMatches(ep("GET", "/download", "reports"), op("GET", "/download", "reports"))).toBe(true);
    expect(endpointMatches(ep("GET", "/download", "api"), op("GET", "/download", "reports"))).toBe(false);
  });

  it("requires the same method and path", () => {
    expect(endpointMatches(ep("POST", "/installations/{}/stats"), stats)).toBe(false);
    expect(endpointMatches(ep("GET", "/installations/{}/overallstats"), stats)).toBe(false);
  });
});

describe("isReadOperation", () => {
  const routes = [ep("POST", "/users/{idUser}/get-site-id")];

  it("treats every GET as a read", () => {
    expect(isReadOperation(op("GET", "/anything"), [])).toBe(true);
  });

  it("treats a POST as a read only when the route table declares it", () => {
    expect(isReadOperation(op("POST", "/users/{idUser}/get-site-id"), routes)).toBe(true);
    expect(isReadOperation(op("POST", "/users/{idUser}/addsite"), routes)).toBe(false);
    expect(isReadOperation(op("DELETE", "/users/{idUser}/get-site-id"), routes)).toBe(false);
  });
});

describe("buildMatrix", () => {
  const me = op("GET", "/users/me");
  const tags = op("GET", "/installations/{idSite}/tags");
  const addTag = op("PUT", "/installations/{idSite}/tags");
  const lookup = op("POST", "/users/{idUser}/get-site-id");
  const download = op("POST", "/overview-download");
  const health = op("GET", "/health", "reports");

  it("marks an operation covered by every tool that reaches it, sorted", () => {
    const matrix = buildMatrix(
      input({
        operations: [me],
        usage: new Map([
          ["vrm_z", [ep("GET", "/users/me")]],
          ["vrm_a", [ep("GET", "/users/me")]],
          ["vrm_other", [ep("GET", "/installations/{}/tags")]]
        ])
      })
    );
    expect(matrix.rows).toEqual([
      { operation: me, read: true, status: "covered", tools: ["vrm_a", "vrm_z"], reason: undefined }
    ]);
  });

  it("covered wins over a policy exclusion (a deprecated read still served by a tool)", () => {
    const matrix = buildMatrix(
      input({
        operations: [me],
        usage: new Map([["vrm_a", [ep("GET", "/users/me")]]]),
        policy: { "vrm GET /users/me": { status: "excluded", reason: "because" } }
      })
    );
    expect(matrix.rows[0]?.status).toBe("covered");
    expect(matrix.rows[0]?.reason).toBeUndefined();
  });

  it("applies policy rules to operations no tool reaches", () => {
    const matrix = buildMatrix(
      input({
        operations: [health, tags],
        policy: {
          "reports GET /health": { status: "excluded", reason: "probe" },
          "vrm GET /installations/{idSite}/tags": { status: "not-yet", reason: "later" }
        }
      })
    );
    expect(matrix.rows).toEqual([
      { operation: health, read: true, status: "excluded", tools: [], reason: "probe" },
      { operation: tags, read: true, status: "not-yet", tools: [], reason: "later" }
    ]);
  });

  it("excludes writes by the read-only rule and leaves uncovered reads as not-yet", () => {
    const matrix = buildMatrix(
      input({ operations: [addTag, tags, lookup], routes: [ep("POST", "/users/{idUser}/get-site-id")] })
    );
    expect(matrix.rows).toEqual([
      { operation: addTag, read: false, status: "excluded", tools: [], reason: WRITE_REASON },
      { operation: tags, read: true, status: "not-yet", tools: [], reason: undefined },
      { operation: lookup, read: true, status: "not-yet", tools: [], reason: undefined }
    ]);
  });

  it("lets a not-yet policy rule declare a POST a read candidate, which a tool may then cover", () => {
    const policy = { "vrm POST /overview-download": { status: "not-yet", reason: "verify first" } } as const;
    expect(buildMatrix(input({ operations: [download], policy })).rows[0]).toEqual({
      operation: download,
      read: true,
      status: "not-yet",
      tools: [],
      reason: "verify first"
    });
    const covered = buildMatrix(
      input({ operations: [download], policy, usage: new Map([["vrm_dl", [ep("POST", "/overview-download")]]]) })
    );
    expect(covered.rows[0]?.status).toBe("covered");
  });

  it("an excluded policy rule does not make a write readable", () => {
    const policy = { "vrm PUT /installations/{idSite}/tags": { status: "excluded", reason: "x" } } as const;
    const row = buildMatrix(input({ operations: [addTag], policy })).rows[0] as MatrixRow;
    expect(row.read).toBe(false);
    expect(row.reason).toBe("x");
  });

  it("fails when a tool reaches a write operation", () => {
    expect(() =>
      buildMatrix(
        input({
          operations: [addTag],
          usage: new Map([
            ["vrm_b", [ep("PUT", "/installations/{}/tags")]],
            ["vrm_a", [ep("PUT", "/installations/{}/tags")]]
          ])
        })
      )
    ).toThrow("vrm PUT /installations/{idSite}/tags changes data, but tools reach it: vrm_a, vrm_b");
  });

  it("covers a write operation only through a declared write route (ADR-012)", () => {
    const tagWrite = ep("PUT", "/installations/{idSite}/tags");
    const reached = new Map([["vrm_add_installation_tag", [ep("PUT", "/installations/{}/tags")]]]);
    const [row] = buildMatrix(input({ operations: [addTag], usage: reached, writes: [tagWrite] })).rows;
    expect(row).toMatchObject({
      read: false,
      status: "covered",
      tools: ["vrm_add_installation_tag"],
      reason: undefined
    });
    expect(() =>
      buildMatrix(
        input({ operations: [addTag], usage: reached, writes: [ep("DELETE", "/installations/{idSite}/tags")] })
      )
    ).toThrow("changes data, but tools reach it: vrm_add_installation_tag");
    const [unused] = buildMatrix(input({ operations: [addTag], writes: [tagWrite] })).rows;
    expect(unused).toMatchObject({ status: "excluded", reason: WRITE_REASON });
  });

  it("fails on policy entries that match no operation", () => {
    expect(() =>
      buildMatrix(
        input({
          operations: [me],
          policy: {
            "vrm GET /gone": { status: "excluded", reason: "x" },
            "vrm GET /also-gone": { status: "excluded", reason: "y" }
          }
        })
      )
    ).toThrow("Policy entries match no operation in the pinned spec: vrm GET /gone; vrm GET /also-gone");
  });

  it("lists calls outside the spec and tools without any operation", () => {
    const matrix = buildMatrix(
      input({
        operations: [me, tags],
        usage: new Map([
          ["vrm_b_none", []],
          ["vrm_mixed", [ep("GET", "/users/me"), ep("GET", "/firmwares")]],
          ["vrm_a_none", []]
        ])
      })
    );
    expect(matrix.rows.map((row) => row.tools)).toEqual([["vrm_mixed"], []]);
    expect(matrix.outside).toEqual([{ tool: "vrm_mixed", endpoint: ep("GET", "/firmwares") }]);
    expect(matrix.withoutOperations).toEqual(["vrm_a_none", "vrm_b_none"]);
  });
});

describe("tally", () => {
  it("counts each status", () => {
    const row = (status: MatrixRow["status"]): MatrixRow => ({
      operation: op("GET", "/x"),
      read: true,
      status,
      tools: [],
      reason: undefined
    });
    expect(
      tally([row("covered"), row("covered"), row("excluded"), row("not-yet"), row("not-yet"), row("not-yet")])
    ).toEqual({
      total: 6,
      covered: 2,
      excluded: 1,
      notYet: 3
    });
    expect(tally([])).toEqual({ total: 0, covered: 0, excluded: 0, notYet: 0 });
  });
});
