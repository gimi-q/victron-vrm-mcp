/**
 * vrm_find_site_id (core): POST /users/{idUser}/get-site-id through a real MCP client against the
 * fake VRM. Contract on the spec-example fixture, the exact request sent, the id parsing (string
 * or number, nothing else), the input pattern, the allowlist refusal and the error matrix.
 */
import { describe, expect, it } from "vitest";
import { ERROR_CASES } from "../../test/support-c/call-tool.js";
import { ENV, ID_USER, ME, call, callOk } from "../../test/support-g/call.js";
import { loadFixture } from "../../test/support/fixtures.js";
import type { FakeReply, FakeVrm } from "../../test/support/fake-vrm.js";

const FIXTURE = loadFixture("users", "get-site-id");
const PATH = `/users/${ID_USER}/get-site-id`;

const script = (reply: FakeReply) => (fake: FakeVrm) => {
  fake.on("GET", "/users/me", { json: ME.body });
  fake.on("POST", PATH, reply);
};

describe("vrm_find_site_id", () => {
  it("maps a portal id to idSite (contract, spec-example)", async () => {
    expect(FIXTURE.provenance.kind).toBe("spec-example");
    const { structured, server } = await callOk(
      "vrm_find_site_id",
      { identifier: " c0619ab1a2b3 " },
      script({ json: FIXTURE.body })
    );
    expect(structured.data).toEqual({ identifier: "c0619ab1a2b3", idSite: 151734 });
    const [request] = server.fake.requestsTo(PATH);
    expect(request?.method).toBe("POST");
    expect(JSON.parse(request?.body ?? "null")).toEqual({ installation_identifier: "c0619ab1a2b3" });
  });

  it("accepts a numeric site_id and refuses anything that is not a positive id", async () => {
    const numeric = await callOk(
      "vrm_find_site_id",
      { identifier: "abc" },
      script({ json: { success: true, records: { site_id: 42 } } })
    );
    expect(numeric.structured.data.idSite).toBe(42);
    for (const siteId of ["0", "12a", "", -3, 1.5, null, "99999999999999999"]) {
      const bad = await call(
        "vrm_find_site_id",
        { identifier: "abc" },
        script({ json: { success: true, records: { site_id: siteId } } })
      );
      expect(bad.structured.error.code, JSON.stringify(siteId)).toBe("invalid_response");
    }
  });

  it("rejects an identifier outside the pattern before calling VRM", async () => {
    for (const identifier of ["", "a/b", "x".repeat(65), "a b", "\u00e9t\u00e9"]) {
      const result = await call("vrm_find_site_id", { identifier }, script({ json: FIXTURE.body }));
      expect(result.isError, identifier).toBe(true);
      expect(result.server.fake.requests).toHaveLength(0);
    }
  });

  it("is refused under VRM_ALLOWED_SITES (the answer cannot be checked before the call)", async () => {
    const result = await call("vrm_find_site_id", { identifier: "abc" }, script({ json: FIXTURE.body }), {
      env: { ...ENV, VRM_ALLOWED_SITES: "151734" }
    });
    expect(result.structured.error.code).toBe("site_not_allowed");
    expect(result.server.fake.requestsTo(PATH)).toHaveLength(0);
  });

  it.each(ERROR_CASES)("maps VRM $label to $code", async (errorCase) => {
    const result = await call("vrm_find_site_id", { identifier: "abc" }, script(errorCase.reply));
    expect(result.isError).toBe(true);
    expect(result.structured.error.code).toBe(errorCase.code);
    if (errorCase.retryAfterSeconds !== undefined) {
      expect(result.structured.error.retryAfterSeconds).toBe(errorCase.retryAfterSeconds);
    }
  });
});
