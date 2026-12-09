/**
 * Test helpers for the alarms, diagnostics and dess tool tests: call one tool through a real MCP
 * client against the fake VRM, and run the shared error-path matrix.
 */
import { expect } from "vitest";
import { connectHttp } from "../support/clients.js";
import { assertMatchesOutputSchema } from "../support/contract.js";
import { TEST_TOKEN, testServer } from "../support/server.js";
import type { FakeReply, FakeVrm } from "../support/fake-vrm.js";
import type { TestServer } from "../support/server.js";
import type { Tool } from "@modelcontextprotocol/client";
import { structuredOf } from "../support/tool-error.js";

export const SLICE_ENV = { VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: "alarms,diagnostics,dess" } as const;

export interface ToolCall {
  readonly server: TestServer;
  readonly tool: Tool;
  readonly result: Awaited<ReturnType<Awaited<ReturnType<typeof connectHttp>>["client"]["callTool"]>>;
  /** structuredContent, typed loosely for assertions. */
  readonly structured: Record<string, any>;
}

export async function callTool(
  name: string,
  args: Record<string, unknown>,
  script: (fake: FakeVrm) => void = () => undefined,
  env: Record<string, string> = SLICE_ENV
): Promise<ToolCall> {
  const server = testServer(env);
  script(server.fake);
  const { client, close } = await connectHttp(server.factory, "modern");
  try {
    const { tools } = await client.listTools();
    const tool = tools.find((candidate) => candidate.name === name);
    expect(tool, `${name} is listed`).toBeDefined();
    const result = await client.callTool({ name, arguments: args });
    return { server, tool: tool as Tool, result, structured: structuredOf(result) as Record<string, any> };
  } finally {
    await close();
  }
}

/** Calls a tool and checks the success contract: schema-valid, not an error, no token leaked. */
export async function callOk(
  name: string,
  args: Record<string, unknown>,
  script: (fake: FakeVrm) => void,
  env?: Record<string, string>
): Promise<ToolCall> {
  const call = await callTool(name, args, script, env);
  expect(call.result.isError, JSON.stringify(call.result.content)).not.toBe(true);
  assertMatchesOutputSchema(call.tool, call.structured);
  call.server.fake.assertNoTokenLeak(call.result);
  return call;
}

export interface ErrorCase {
  readonly label: string;
  readonly reply: FakeReply;
  readonly code: string;
  readonly retryAfterSeconds?: number;
}

/** The error matrix every tool must map: 401, 403, 404, 429 + Retry-After, 5xx, success:false. */
export const ERROR_CASES: readonly ErrorCase[] = [
  { label: "401", reply: { status: 401, json: { success: false, errors: "Invalid token" } }, code: "auth" },
  {
    label: "403",
    reply: { status: 403, json: { success: false, errors: "No rights", error_code: "forbidden" } },
    code: "forbidden"
  },
  { label: "404", reply: { status: 404, json: { success: false, errors: "Not found" } }, code: "not_found" },
  {
    label: "429 with Retry-After",
    reply: { status: 429, json: { success: false, errors: "Too many" }, headers: { "retry-after": "7" } },
    code: "rate_limited",
    retryAfterSeconds: 7
  },
  { label: "502", reply: { status: 502, body: "<html>bad gateway</html>" }, code: "upstream_unavailable" },
  {
    label: "200 success:false",
    reply: { json: { success: false, errors: "Something odd", error_code: "odd" } },
    code: "api_error"
  }
];

/** Runs one error case and returns the structured error. */
export async function callError(
  name: string,
  args: Record<string, unknown>,
  path: string,
  errorCase: ErrorCase
): Promise<Record<string, any>> {
  const call = await callTool(name, args, (fake) => fake.on("GET", path, errorCase.reply));
  expect(call.result.isError).toBe(true);
  call.server.fake.assertNoTokenLeak(call.result);
  const error = call.structured.error as Record<string, any>;
  expect(error.code).toBe(errorCase.code);
  if (errorCase.retryAfterSeconds !== undefined) expect(error.retryAfterSeconds).toBe(errorCase.retryAfterSeconds);
  return error;
}

/** A site outside VRM_ALLOWED_SITES is refused before any request is sent. */
export async function expectSiteRefused(name: string, args: Record<string, unknown>): Promise<void> {
  const call = await callTool(name, args, () => undefined, { ...SLICE_ENV, VRM_ALLOWED_SITES: "999" });
  expect(call.result.isError).toBe(true);
  expect(call.structured.error.code).toBe("site_not_allowed");
  expect(call.server.fake.requests).toHaveLength(0);
}
