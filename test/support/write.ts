/**
 * Write-tier test helpers (ADR-012): a client that answers approval requests as a scripted human,
 * a server with writes on for one site, and the VRM routes every write reads.
 */
import { expect } from "vitest";
import { connect } from "./clients.js";
import { assertMatchesOutputSchema } from "./contract.js";
import { loadFixture } from "./fixtures.js";
import { TEST_TOKEN, testServer } from "./server.js";
import { structuredOf } from "./tool-error.js";
import type { ClientSetup, Era, TestTransport } from "./clients.js";
import type { FakeVrm } from "./fake-vrm.js";
import type { TestServer, TestServerOptions } from "./server.js";
import type { Tool } from "@modelcontextprotocol/client";

export const SITE = 151_734;
export const SITE_NAME = "35ft Yacht";
export const WRITE_ENV = {
  VRM_TOKEN: TEST_TOKEN,
  VRM_TOOLSETS: "core",
  VRM_WRITE: "1",
  VRM_WRITE_SITES: String(SITE)
} as const;

/** What the scripted human answers: an elicitation result, silence, or no elicitation at all. */
export type Human =
  | { readonly action: "accept"; readonly content?: Record<string, unknown> }
  | { readonly action: "decline" | "cancel" }
  | "silent"
  | "incapable";

export const APPROVE: Human = { action: "accept", content: { approve: true } };

export interface Prompt {
  readonly message: string;
  readonly requestedSchema: unknown;
}

/** Registers form elicitation and answers each request with the next of `answers` (the last repeats). */
export function human(answers: readonly Human[], prompts: Prompt[]): ClientSetup {
  return (client) => {
    if (answers[0] === "incapable") return;
    client.registerCapabilities({ elicitation: { form: {} } });
    let index = 0;
    client.setRequestHandler("elicitation/create", async (request) => {
      const params = request.params as unknown as Prompt;
      prompts.push({ message: params.message, requestedSchema: params.requestedSchema });
      const answer = answers[Math.min(index, answers.length - 1)] as Human;
      index += 1;
      if (answer === "silent") return new Promise(() => undefined);
      return answer as never;
    });
  };
}

/** The reads every write makes before it plans: the account and the site's name. */
export function scriptSite(fake: FakeVrm): FakeVrm {
  return fake
    .on("GET", "/users/me", { json: loadFixture("users", "me").body })
    .on("GET", "/users/22/installations", { json: loadFixture("location", "installation-extended").body });
}

export interface WriteCall {
  readonly server: TestServer;
  readonly tool: Tool;
  readonly result: { isError?: boolean; content: { type: string; text?: string }[] } & Record<string, unknown>;
  readonly structured: Record<string, any>;
  readonly prompts: readonly Prompt[];
  /** Parsed audit entries the server logged. */
  readonly audits: readonly Record<string, any>[];
}

export interface WriteCallOptions {
  readonly script?: (fake: FakeVrm) => void;
  readonly env?: Record<string, string>;
  readonly era?: Era;
  readonly transport?: TestTransport;
  readonly answers?: readonly Human[];
  readonly server?: TestServer;
  readonly options?: TestServerOptions;
}

export function auditsOf(server: TestServer): Record<string, any>[] {
  return server.logs
    .map((line) => JSON.parse(line) as Record<string, any>)
    .filter((line) => line.msg === "vrm write audit")
    .map((line) => line.audit as Record<string, any>);
}

/** Calls one write tool through a real client that answers approvals as `answers` says. */
export async function callWrite(
  name: string,
  args: Record<string, unknown>,
  options: WriteCallOptions = {}
): Promise<WriteCall> {
  const server = options.server ?? testServer(options.env ?? WRITE_ENV, undefined, options.options);
  scriptSite(server.fake);
  options.script?.(server.fake);
  const prompts: Prompt[] = [];
  const { client, close } = await connect(
    server.factory,
    options.era ?? "modern",
    options.transport ?? "http",
    human(options.answers ?? [APPROVE], prompts)
  );
  try {
    const { tools } = await client.listTools();
    const tool = tools.find((candidate) => candidate.name === name);
    expect(tool, `${name} is listed`).toBeDefined();
    const result = (await client.callTool({ name, arguments: args })) as WriteCall["result"];
    server.fake.assertNoTokenLeak(result);
    return {
      server,
      tool: tool as Tool,
      result,
      structured: (structuredOf(result) ?? {}) as Record<string, any>,
      prompts,
      audits: auditsOf(server)
    };
  } finally {
    await close();
  }
}

/** A write call that must succeed at the protocol level and match the listed output schema. */
export async function callWriteOk(
  name: string,
  args: Record<string, unknown>,
  options: WriteCallOptions = {}
): Promise<WriteCall> {
  const call = await callWrite(name, args, options);
  expect(call.result.isError, JSON.stringify(call.result.content)).not.toBe(true);
  assertMatchesOutputSchema(call.tool, call.structured);
  return call;
}

/** The structured error of a failed write call. */
export function errorOf(call: WriteCall): Record<string, any> {
  expect(call.result.isError, JSON.stringify(call.result.content)).toBe(true);
  const block = call.result.content.find((item) => item.text?.startsWith('{"error":') === true);
  return (JSON.parse(block?.text ?? "{}") as { error: Record<string, any> }).error;
}

/** Requests that changed state (anything but GET). */
export function writesSent(fake: FakeVrm) {
  return fake.requests.filter((request) => request.method !== "GET");
}
