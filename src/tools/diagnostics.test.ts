/**
 * Diagnostics tools through a real MCP client against the fake VRM: contract tests on fixtures
 * with provenance, staleness, filters, paging, the error matrix and the site allowlist.
 */
import { describe, expect, it } from "vitest";
import { callError, callOk, callTool, ERROR_CASES, expectSiteRefused } from "../../test/support-c/call-tool.js";
import { loadFixture } from "../../test/support/fixtures.js";
import { registrationHost } from "../../test/support/host.js";
import { register } from "./diagnostics.js";
import type { ToolCall } from "../../test/support-c/call-tool.js";
import { structuredOf } from "../../test/support/tool-error.js";

/** retryable per error code (src/vrm/errors.ts defaults; no tool here overrides them). */
const RETRYABLE: Readonly<Record<string, boolean>> = {
  auth: false,
  forbidden: false,
  not_found: false,
  rate_limited: true,
  upstream_unavailable: true,
  api_error: false
};

/** Input-schema rejections come from the SDK: text only, no structuredContent. */
function expectInputError(call: ToolCall, tool: string, detail: string): void {
  expect(call.result.isError).toBe(true);
  expect(structuredOf(call.result)).toBeUndefined();
  expect((call.result.content as { text: string }[])[0]?.text).toBe(
    `Input validation error: Invalid arguments for tool ${tool}: ${detail}`
  );
  expect(call.server.fake.requests).toHaveLength(0);
}

const DIAG = loadFixture("diagnostics", "diagnostics");
const ATTRS = loadFixture("diagnostics", "data-attributes");
const FW = loadFixture("diagnostics", "firmwares");
const FW_MISSING = loadFixture("diagnostics", "firmwares-missing-version");
const SITE = 151734;
const DIAG_PATH = `/installations/${SITE}/diagnostics`;
const FW_ARGS = { feedChannel: "release", victronConnectVersion: "6.10" };

describe("vrm_get_diagnostics", () => {
  it("returns compact readings with age and stale flags (contract test)", async () => {
    expect(DIAG.provenance.kind).toBe("spec-example");
    const { structured, server } = await callOk("vrm_get_diagnostics", { idSite: SITE }, (fake) =>
      fake.on("GET", DIAG_PATH, { json: DIAG.body })
    );
    expect(Object.fromEntries(server.fake.requestsTo(DIAG_PATH)[0]?.query ?? [])).toEqual({ page: "1", count: "100" });
    expect(structured.data).toEqual({
      idSite: SITE,
      locationWithheld: 0,
      staleAfterS: 1800,
      staleCount: 1,
      timeZone: "UTC",
      records: [
        {
          code: "IV1",
          description: "Input voltage phase 1",
          value: "231 V",
          rawValue: 230.6,
          unit: "V",
          device: "Gateway",
          instance: 0,
          idDataAttribute: 1,
          loggedAt: "2026-12-07T12:00:00+00:00",
          ageS: 0,
          stale: false
        },
        {
          code: "bs",
          description: "State of charge",
          value: "87.5 %",
          rawValue: 87.5,
          unit: "%",
          device: "Battery Monitor",
          instance: 288,
          idDataAttribute: 51,
          // Logged 15 minutes "in the future" (GX clock skew): age clamps to 0.
          loggedAt: "2026-12-07T12:15:00+00:00",
          ageS: 0,
          stale: false
        },
        {
          code: "ScS",
          description: "Charge state",
          value: "Float",
          rawValue: 5,
          unit: null,
          device: "Solar Charger",
          instance: 279,
          idDataAttribute: 85,
          loggedAt: "2026-12-06T05:46:40+00:00",
          ageS: 108800,
          stale: true
        }
      ],
      paging: { page: 1, count: 100, total: 3, nextPage: null }
    });
  });

  it("filters by code, device and instance within the page and honours staleAfterS", async () => {
    const { structured, server } = await callOk(
      "vrm_get_diagnostics",
      { idSite: SITE, page: 2, count: 3, codes: ["ScS", "bs"], device: "solar", instance: 279, staleAfterS: 604_800 },
      (fake) => fake.on("GET", DIAG_PATH, { json: { ...(DIAG.body as object), num_records: 7 } })
    );
    expect(Object.fromEntries(server.fake.requestsTo(DIAG_PATH)[0]?.query ?? [])).toEqual({ page: "2", count: "3" });
    expect(structured.data.records.map((record: { code: string }) => record.code)).toEqual(["ScS"]);
    expect(structured.data.records[0].stale).toBe(false);
    // Paging follows VRM's 7 records, not the filtered page.
    expect(structured.data.paging).toEqual({ page: 2, count: 3, total: 7, nextPage: 3 });
  });

  it("accepts the single-object records shape the spec documents", async () => {
    const one = (DIAG.body as { records: unknown[] }).records[0];
    const { structured } = await callOk("vrm_get_diagnostics", { idSite: SITE }, (fake) =>
      fake.on("GET", DIAG_PATH, { json: { success: true, records: one, num_records: 1 } })
    );
    expect(structured.data.records.map((record: { code: string }) => record.code)).toEqual(["IV1"]);
    expect(structured.data.records[0]).toEqual({
      code: "IV1",
      description: "Input voltage phase 1",
      value: "231 V",
      rawValue: 230.6,
      unit: "V",
      device: "Gateway",
      instance: 0,
      idDataAttribute: 1,
      loggedAt: "2026-12-07T12:00:00+00:00",
      ageS: 0,
      stale: false
    });
    expect(structured.data.paging).toEqual({ page: 1, count: 100, total: 1, nextPage: null });
  });

  it("explains the demo 403 as a rights problem", async () => {
    const call = await callTool("vrm_get_diagnostics", { idSite: SITE }, (fake) =>
      fake.on("GET", DIAG_PATH, { status: 403, json: { success: false, errors: "No rights", error_code: "forbidden" } })
    );
    expect(call.structured.error).toMatchObject({
      code: "forbidden",
      retryable: false,
      hint: "Diagnostics need technician or admin rights on the site."
    });
  });

  it.each(ERROR_CASES)("maps VRM $label to $code", async (errorCase) => {
    const error = await callError("vrm_get_diagnostics", { idSite: SITE }, DIAG_PATH, errorCase);
    expect(error.retryable).toBe(RETRYABLE[errorCase.code]);
  });

  it("reports a changed VRM shape as invalid_response", async () => {
    const call = await callTool("vrm_get_diagnostics", { idSite: SITE }, (fake) =>
      fake.on("GET", DIAG_PATH, { json: { success: true, records: "nope" } })
    );
    expect(call.structured.error).toMatchObject({
      code: "invalid_response",
      retryable: false,
      why: "unexpected response shape at records: Invalid input"
    });
  });

  it("refuses a site outside VRM_ALLOWED_SITES", async () => {
    await expectSiteRefused("vrm_get_diagnostics", { idSite: SITE });
  });
});

describe("vrm_get_data_attributes", () => {
  // Regression (live demo smoke 2026-12-08): the demo's 403 came with a hint about a site.
  it("explains a 403 without talking about a site", async () => {
    const call = await callTool("vrm_get_data_attributes", {}, (fake) =>
      fake.on("GET", "/data-attributes", { status: 403, json: { success: false, errors: "No rights" } })
    );
    expect(call.structured.error).toMatchObject({ code: "forbidden", retryable: false });
    expect(call.structured.error.nextTool).not.toBe("vrm_list_installations");
    expect(call.structured.error.hint).toMatch(/not tied to a site/);
    expect(call.structured.error.hint).not.toMatch(/requested site/);
  });

  it("searches the catalogue and slices it (contract test)", async () => {
    expect(ATTRS.provenance.kind).toBe("spec-example");
    const { structured, server } = await callOk("vrm_get_data_attributes", { search: "VOLT", limit: 1 }, (fake) =>
      fake.on("GET", "/data-attributes", { json: ATTRS.body })
    );
    expect([...(server.fake.requestsTo("/data-attributes")[0]?.query.keys() ?? [])]).toEqual([]);
    expect(structured.data).toEqual({
      total: 4,
      matched: 2,
      attributes: [
        { idDataAttribute: 1, code: "IV1", description: "Input voltage phase 1", unit: "V", dataType: "float" }
      ],
      nextOffset: 1
    });
  });

  it.each(ERROR_CASES)("maps VRM $label to $code", async (errorCase) => {
    const error = await callError("vrm_get_data_attributes", {}, "/data-attributes", errorCase);
    expect(error.retryable).toBe(RETRYABLE[errorCase.code]);
  });
});

describe("vrm_get_firmwares", () => {
  it("lists firmware without the presigned download URLs (contract test)", async () => {
    expect(FW.provenance.kind).toBe("demo-live");
    const { structured, server, result } = await callOk(
      "vrm_get_firmwares",
      { ...FW_ARGS, productId: "0xa321" },
      (fake) => fake.on("GET", "/firmwares", { json: FW.body })
    );
    expect(Object.fromEntries(server.fake.requestsTo("/firmwares")[0]?.query ?? [])).toEqual(FW_ARGS);
    expect(structured.data).toEqual({
      total: 4,
      matched: 1,
      firmwares: [
        {
          idProduct: "0xA321",
          version: "3.21",
          firmwareVersion: 205311,
          minVersion: "3.00",
          fileName: "bsc_ip22_nrf51_rev1.app.release.bup",
          md5sum: "9fed5963c850572cccb1d0093f99411d",
          idRelease: 337
        }
      ],
      nextOffset: null
    });
    expect(JSON.stringify(result)).not.toContain("amazonaws");
  });

  it("requires both VRM parameters at the input schema", async () => {
    expectInputError(
      await callTool("vrm_get_firmwares", { feedChannel: "release" }),
      "vrm_get_firmwares",
      "victronConnectVersion: Invalid input: expected string, received undefined"
    );
  });

  it("passes VRM's own wording through when it still rejects the request", async () => {
    expect(FW_MISSING.provenance.kind).toBe("demo-live");
    const call = await callTool("vrm_get_firmwares", FW_ARGS, (fake) =>
      fake.on("GET", "/firmwares", { status: FW_MISSING.status ?? 400, json: FW_MISSING.body })
    );
    expect(call.structured.error).toMatchObject({
      code: "bad_request",
      retryable: false,
      why: "victronConnectVersion parameter is mandatory."
    });
  });

  it.each(ERROR_CASES)("maps VRM $label to $code", async (errorCase) => {
    const error = await callError("vrm_get_firmwares", FW_ARGS, "/firmwares", errorCase);
    expect(error.retryable).toBe(RETRYABLE[errorCase.code]);
  });
});

describe("diagnostics domain", () => {
  it("registers three typed tools in the diagnostics toolset, with no legacy tool left", () => {
    const host = registrationHost();
    register(host);
    expect(host.queued.map((tool) => [tool.name, tool.toolset])).toEqual([
      ["vrm_get_diagnostics", "diagnostics"],
      ["vrm_get_data_attributes", "diagnostics"],
      ["vrm_get_firmwares", "diagnostics"]
    ]);
    for (const tool of host.queued) expect(tool.output.shape).not.toHaveProperty("endpoint");
  });
});
