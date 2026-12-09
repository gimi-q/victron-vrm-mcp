import { McpServer, ProtocolError } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { connectHttp } from "../../test/support/clients.js";
import { TEST_TOKEN, testServer } from "../../test/support/server.js";
import { createLogger } from "../log.js";
import {
  DEFAULT_NEXT_TOOL,
  createToolHost,
  defineTool,
  finalizeTools,
  registerVrmTool,
  toolErrorOf
} from "../registry.js";
import { ERROR_DEFAULTS, VRM_ERROR_CODES, VrmError } from "../vrm/errors.js";
import {
  ErrorReference,
  INTERNAL_HINT,
  INVALID_PARAMS_CODES,
  SERVER_ERRORS,
  errorReference,
  toProtocolError
} from "./errors.js";
import type { ToolErrorCode } from "../registry.js";

describe("toProtocolError", () => {
  it("maps request problems to -32602 and everything else to -32603", () => {
    expect([...INVALID_PARAMS_CODES].sort()).toEqual(["bad_request", "not_found", "site_not_allowed"]);
    for (const code of VRM_ERROR_CODES) {
      const error = toProtocolError(new VrmError(code));
      expect(error).toBeInstanceOf(ProtocolError);
      expect([code, error.code]).toEqual([code, INVALID_PARAMS_CODES.has(code) ? -32602 : -32603]);
      expect(error.data).toStrictEqual({
        code,
        retryable: ERROR_DEFAULTS[code].retryable,
        hint: ERROR_DEFAULTS[code].hint
      });
      expect(error.message).toBe(ERROR_DEFAULTS[code].what);
    }
  });

  it("keeps the cause, an overridden hint and retryAfterSeconds", () => {
    const error = toProtocolError(
      new VrmError("rate_limited", { why: "slow down", retryAfterSeconds: 9, hint: "Wait.", httpStatus: 429 })
    );
    expect(error.message).toBe("VRM rate limit reached (HTTP 429): slow down");
    expect(error.data).toEqual({ code: "rate_limited", retryable: true, retryAfterSeconds: 9, hint: "Wait." });
  });

  it("hides the details of anything that is not a VrmError", () => {
    for (const thrown of [new TypeError("secret detail"), "a string"]) {
      const error = toProtocolError(thrown);
      expect([error.code, error.message, error.data]).toEqual([
        -32603,
        "Internal error in this MCP server",
        { code: "internal", retryable: false, hint: INTERNAL_HINT }
      ]);
    }
  });
});

describe("errorReference", () => {
  it("matches its schema and lists every tool error code once, VRM codes first", () => {
    const reference = errorReference();
    expect(ErrorReference.parse(reference)).toEqual(reference);
    const codes: ToolErrorCode[] = [...VRM_ERROR_CODES, "output_too_large", "internal"];
    expect(reference.codes.map((entry) => entry.code)).toEqual(codes);
  });

  it("is generated from the taxonomy and the registry defaults", () => {
    const reference = errorReference();
    for (const code of VRM_ERROR_CODES) {
      expect(reference.codes.find((entry) => entry.code === code)).toEqual({
        code,
        source: "vrm",
        retryable: ERROR_DEFAULTS[code].retryable,
        summary: ERROR_DEFAULTS[code].what,
        hint: ERROR_DEFAULTS[code].hint,
        nextTool: DEFAULT_NEXT_TOOL[code] ?? null
      });
    }
    expect(reference.codes.find((entry) => entry.code === "site_not_allowed")?.nextTool).toBe("vrm_list_installations");
    expect(reference.codes.find((entry) => entry.code === "auth")?.nextTool).toBeNull();
    expect(reference.codes.filter((entry) => entry.source === "server")).toEqual([
      {
        code: "output_too_large",
        source: "server",
        retryable: false,
        ...SERVER_ERRORS.output_too_large,
        nextTool: null
      },
      { code: "internal", source: "server", retryable: false, ...SERVER_ERRORS.internal, nextTool: null }
    ]);
  });

  it("documents the structured error fields and the JSON-RPC codes", () => {
    const reference = errorReference();
    expect(Object.keys(reference.toolErrors.fields)).toEqual([
      "code",
      "message",
      "why",
      "httpStatus",
      "retryable",
      "retryAfterSeconds",
      "hint",
      "nextTool",
      "vrmErrorCode"
    ]);
    expect(reference.protocolErrors.map((entry) => entry.jsonRpcCode)).toEqual([-32602, -32603]);
    expect(JSON.stringify(reference)).toMatch(/^[\x20-\x7e]*$/);
    expect({ toolErrors: reference.toolErrors, protocolErrors: reference.protocolErrors }).toMatchSnapshot();
  });
});

describe("SERVER_ERRORS wording matches what the registry returns", () => {
  it("output_too_large", async () => {
    const server = testServer({ VRM_TOKEN: TEST_TOKEN, VRM_MAX_OUTPUT_BYTES: "1024" });
    server.fake.on("GET", "/users/me", { json: { success: true, user: { id: 1, name: "x".repeat(2000) } } });
    const { client, close } = await connectHttp(server.factory, "modern");
    const result = await client.callTool({ name: "vrm_get_user_me", arguments: {} });
    await close();
    const error = toolErrorOf(result);
    expect(error).toMatchObject({
      code: "output_too_large",
      retryable: false,
      hint: SERVER_ERRORS.output_too_large.hint
    });
  });

  it("internal", async () => {
    const tool = defineTool({
      name: "vrm_get_failure",
      title: "Fail",
      toolset: "core",
      description: "Get a failure on purpose for this test; it never calls VRM and returns no data at all, ever.",
      input: z.strictObject({}),
      output: z.object({}),
      handler: () => Promise.reject(new Error("broken"))
    });
    const factory = () => {
      const server = new McpServer({ name: "t", version: "0" });
      const unused = {
        demo: false,
        request: () => Promise.reject(new Error("x")),
        getJson: () => Promise.reject(new Error("x"))
      };
      const host = createToolHost(server, {
        config: { maxOutputBytes: 10_000, exposePii: false, locationPrecision: "none" },
        vrm: unused,
        logger: createLogger({ level: "silent" })
      });
      registerVrmTool(host, tool);
      finalizeTools(host, { toolsets: ["core"], tools: undefined, readOnly: true });
      return server;
    };
    const { client, close } = await connectHttp(factory, "modern");
    const result = await client.callTool({ name: "vrm_get_failure", arguments: {} });
    await close();
    const error = toolErrorOf(result);
    expect(error).toMatchObject({
      code: "internal",
      message: SERVER_ERRORS.internal.summary,
      hint: SERVER_ERRORS.internal.hint
    });
  });
});
