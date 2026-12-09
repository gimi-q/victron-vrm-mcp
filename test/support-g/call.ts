/**
 * Test helpers for the composite and fleet tools: call a tool through a real MCP client against
 * the fake VRM, with the manual clock set to a chosen instant, and optionally collect progress
 * notifications. Also builds mock fleets of any size.
 */
import { expect } from "vitest";
import { connectHttp } from "../support/clients.js";
import { assertMatchesOutputSchema } from "../support/contract.js";
import { loadFixture } from "../support/fixtures.js";
import { TEST_TOKEN, testServer } from "../support/server.js";
import type { FakeVrm } from "../support/fake-vrm.js";
import type { TestServer } from "../support/server.js";
import type { Tool } from "@modelcontextprotocol/client";
import { structuredOf } from "../support/tool-error.js";

export const ENV = { VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: "core,composites,fleet" } as const;
export const ME = loadFixture("users", "me");
/** idUser of the demo account in the users/me fixture. */
export const ID_USER = 22;
export const INSTALLATIONS_PATH = `/users/${ID_USER}/installations`;

export interface Call {
  readonly server: TestServer;
  readonly tool: Tool;
  readonly isError: boolean;
  readonly structured: Record<string, any>;
  readonly result: unknown;
  readonly progress: { progress: number; total?: number | undefined; message?: string | undefined }[];
}

export interface CallOptions {
  readonly env?: Record<string, string>;
  /** Epoch ms for the manual clock. */
  readonly at?: number;
  readonly progress?: boolean;
  /** Reuse a server (and its cache and limiter) across calls. */
  readonly server?: TestServer;
}

export async function call(
  name: string,
  args: Record<string, unknown>,
  script: (fake: FakeVrm) => void = () => undefined,
  options: CallOptions = {}
): Promise<Call> {
  const server = options.server ?? testServer(options.env ?? ENV);
  if (options.at !== undefined) server.clock.current = options.at;
  script(server.fake);
  const { client, close } = await connectHttp(server.factory, "modern");
  const progress: Call["progress"] = [];
  try {
    const { tools } = await client.listTools();
    const tool = tools.find((candidate) => candidate.name === name);
    expect(tool, `${name} is listed`).toBeDefined();
    const result = await client.callTool(
      { name, arguments: args },
      options.progress === true ? { onprogress: (update) => progress.push(update) } : {}
    );
    server.fake.assertNoTokenLeak(result);
    return {
      server,
      tool: tool as Tool,
      isError: result.isError === true,
      structured: structuredOf(result) as Record<string, any>,
      result,
      progress
    };
  } finally {
    await close();
  }
}

/** A successful call: not an error, and structuredContent matches the listed outputSchema. */
export async function callOk(
  name: string,
  args: Record<string, unknown>,
  script: (fake: FakeVrm) => void,
  options?: CallOptions
): Promise<Call> {
  const result = await call(name, args, script, options);
  expect(result.isError, JSON.stringify(result.structured)).toBe(false);
  assertMatchesOutputSchema(result.tool, result.structured);
  return result;
}

export interface MockSite {
  readonly idSite: number;
  readonly name: string;
  readonly timezone: string;
  readonly last_timestamp: number;
  readonly alarm: boolean;
  readonly num_alarms: number;
}

/**
 * A fleet of `size` sites: ids 100000 + i, last seen i seconds before `nowS`; every tenth site
 * (i % 10 === 3) has 1 to 4 active alarms.
 */
export function mockFleet(size: number, nowS: number): MockSite[] {
  return Array.from({ length: size }, (_, index) => {
    const alarms = index % 10 === 3 ? 1 + (index % 4) : 0;
    return {
      idSite: 100_000 + index,
      name: `Site ${index}`,
      timezone: "UTC",
      last_timestamp: nowS - index,
      alarm: alarms > 0,
      num_alarms: alarms
    };
  });
}

/** Scripts /users/me and the extended installation list for a mock fleet. */
export function withFleet(fake: FakeVrm, sites: readonly MockSite[]): void {
  fake.on("GET", "/users/me", { json: ME.body });
  fake.on("GET", INSTALLATIONS_PATH, { json: { success: true, records: sites } });
}

/** The site id in a /installations/{idSite}/... path. */
export function siteOf(path: string): number {
  return Number(/^\/installations\/(\d+)\//.exec(path)?.[1]);
}
