/**
 * Progress notifications (src/registry.ts progressReporter, ctx.progress). Added by B2-G for the
 * fleet engine; approved by the lead with these rules: best effort (a failed send is logged at
 * debug and never fails the call), at most about 4 per second with the final one always sent,
 * monotonic values, nothing without a progressToken.
 */
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { connectHttp } from "../test/support/clients.js";
import { mockFleet, siteOf, withFleet } from "../test/support-g/call.js";
import { TEST_TOKEN, testServer } from "../test/support/server.js";
import { createLogger } from "./log.js";
import {
  PROGRESS_INTERVAL_MS,
  createToolHost,
  defineTool,
  finalizeTools,
  progressReporter,
  registerVrmTool
} from "./registry.js";
import type { ProgressSource } from "./registry.js";
import type { Era } from "../test/support/clients.js";
import type { McpServer } from "@modelcontextprotocol/server";

function source(progressToken: string | number | undefined, fail = false) {
  const sent: { progress: number; total: number; message?: string }[] = [];
  const value: ProgressSource = {
    ...(progressToken === undefined ? {} : { _meta: { progressToken } }),
    notify: (notification) => {
      sent.push(notification.params);
      return fail ? Promise.reject(new Error("transport closed")) : Promise.resolve();
    }
  };
  return { value, sent };
}

function clock(start = 0) {
  const state = { now: start };
  return { state, now: () => state.now };
}

const silent = createLogger({ level: "silent" });

describe("progressReporter", () => {
  it("is undefined when the client sent no progressToken", () => {
    expect(progressReporter(source(undefined).value, { now: () => 0, logger: silent })).toBeUndefined();
    expect(
      progressReporter({ _meta: {}, notify: () => Promise.resolve() }, { now: () => 0, logger: silent })
    ).toBeUndefined();
  });

  it("sends the client's token, with the message only when given", () => {
    const { value, sent } = source(7);
    const time = clock();
    const report = progressReporter(value, { now: time.now, logger: silent });
    report?.(1, 4, "SoC: 1 of 4 sites");
    time.state.now += PROGRESS_INTERVAL_MS;
    report?.(2, 4);
    expect(sent).toEqual([
      { progressToken: 7, progress: 1, total: 4, message: "SoC: 1 of 4 sites" },
      { progressToken: 7, progress: 2, total: 4 }
    ]);
  });

  it("sends at most one per interval, but always the final one", () => {
    const { value, sent } = source("t");
    const time = clock(1000);
    const report = progressReporter(value, { now: time.now, logger: silent });
    for (let done = 1; done <= 10; done += 1) {
      report?.(done, 10);
      time.state.now += 100;
    }
    // Sent at t=1000 (1), 1300 (4), 1600 (7), then the final 10 at t=1900.
    expect(sent.map((item) => item.progress)).toEqual([1, 4, 7, 10]);
    // Exactly at the interval boundary a notification goes out.
    const second = source("u");
    const at = clock();
    const other = progressReporter(second.value, { now: at.now, logger: silent });
    other?.(1, 9);
    at.state.now = PROGRESS_INTERVAL_MS - 1;
    other?.(2, 9);
    at.state.now = PROGRESS_INTERVAL_MS;
    other?.(3, 9);
    expect(second.sent.map((item) => item.progress)).toEqual([1, 3]);
  });

  it("never sends a value that does not increase", () => {
    const { value, sent } = source(1);
    const time = clock();
    const report = progressReporter(value, { now: time.now, logger: silent });
    report?.(3, 5);
    time.state.now += 1000;
    report?.(3, 5);
    report?.(2, 5);
    report?.(Number.NaN, 5);
    report?.(5, 5);
    report?.(5, 5);
    expect(sent.map((item) => item.progress)).toEqual([3, 5]);
  });

  it("logs a failed send at debug and never throws", async () => {
    const { value, sent } = source("t", true);
    const lines: string[] = [];
    const logger = createLogger({ level: "debug", sink: (line) => lines.push(line) });
    expect(() => progressReporter(value, { now: () => 0, logger })?.(1, 1)).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(sent).toHaveLength(1);
    expect(lines.map((line) => JSON.parse(line) as Record<string, unknown>)).toEqual([
      expect.objectContaining({ level: "debug", msg: "progress notification not sent", why: "transport closed" })
    ]);
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a non-Error rejection is the case under test
    const plain: ProgressSource = { _meta: { progressToken: 1 }, notify: () => Promise.reject("gone") };
    progressReporter(plain, { now: () => 0, logger })?.(1, 1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(lines.at(-1)).toContain('"why":"gone"');
  });
});

describe("ctx.progress in a tool call", () => {
  it("lets the call succeed when every notification send fails", async () => {
    type Handler = (args: unknown, ctx: unknown) => Promise<{ isError?: boolean; structuredContent?: unknown }>;
    let handler: Handler | undefined;
    const server = { registerTool: (_name: string, _config: unknown, cb: Handler) => (handler = cb) };
    const lines: string[] = [];
    const host = createToolHost(server as unknown as McpServer, {
      config: { maxOutputBytes: 100_000, exposePii: false, locationPrecision: "none" },
      vrm: {
        demo: false,
        request: () => Promise.reject(new Error("x")),
        getJson: () => Promise.reject(new Error("x"))
      },
      logger: createLogger({ level: "debug", sink: (line) => lines.push(line) }),
      now: () => 0
    });
    registerVrmTool(
      host,
      defineTool({
        name: "vrm_progress_probe",
        title: "Probe",
        toolset: "core",
        description: "Get nothing; reports progress over 3 steps (count 3, max 3) for the progress tests only.",
        input: z.strictObject({}),
        output: z.object({ steps: z.int() }),
        handler: (_args, ctx) => {
          for (let step = 1; step <= 3; step += 1) ctx.progress?.(step, 3);
          return Promise.resolve({ steps: 3 });
        }
      })
    );
    finalizeTools(host, { toolsets: ["core"], tools: undefined, readOnly: true });
    const result = await handler?.(
      {},
      {
        mcpReq: {
          signal: new AbortController().signal,
          _meta: { progressToken: "p" },
          notify: () => Promise.reject(new Error("closed"))
        }
      }
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(result?.isError).toBeUndefined();
    expect(result?.structuredContent).toMatchObject({ data: { steps: 3 } });
    // The first and the final notification were attempted, both failed, both logged.
    expect(lines.filter((line) => line.includes("progress notification not sent"))).toHaveLength(2);
  });
});

describe("progress through an in-process SDK client", () => {
  const ERAS: readonly Era[] = ["modern", "legacy"];

  async function fleetCall(era: Era, withProgress: boolean) {
    const server = testServer({ VRM_TOKEN: TEST_TOKEN, VRM_TOOLSETS: "fleet" });
    const nowS = server.clock.now() / 1000;
    withFleet(server.fake, mockFleet(5, nowS));
    server.fake.on("GET", "/installation-data-attributes", { status: 403, json: { success: false, errors: "No" } });
    server.fake.on("GET", /^\/installations\/\d+\/stats$/, (request) => ({
      json: { success: true, records: { bs: [[(nowS - 600) * 1000, siteOf(request.path) % 100]] } }
    }));
    const { client, close } = await connectHttp(server.factory, era);
    const updates: unknown[] = [];
    const other: unknown[] = [];
    client.fallbackNotificationHandler = (notification) => {
      other.push(notification);
      return Promise.resolve();
    };
    try {
      const result = await client.callTool(
        { name: "vrm_fleet_soc_overview", arguments: {} },
        withProgress ? { onprogress: (update) => updates.push(update) } : {}
      );
      expect(result.isError).not.toBe(true);
      return { updates, other };
    } finally {
      await close();
    }
  }

  it.each(ERAS)("%s client: receives throttled, increasing progress ending at the total", async (era) => {
    const { updates } = await fleetCall(era, true);
    // The manual clock does not move between sites, so only the first and the final one pass.
    expect(updates).toEqual([
      { progress: 1, total: 5, message: "SoC: 1 of 5 sites" },
      { progress: 5, total: 5, message: "SoC: 5 of 5 sites" }
    ]);
  });

  it.each(ERAS)("%s client: no progressToken, no progress notification", async (era) => {
    const { updates, other } = await fleetCall(era, false);
    expect(updates).toEqual([]);
    expect(other.filter((item) => (item as { method?: string }).method === "notifications/progress")).toEqual([]);
  });
});
