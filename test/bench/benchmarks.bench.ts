/**
 * Benchmarks for docs/BENCHMARKS.md. Not part of `npm test` (the file name does not match the
 * test include); run them on a quiet machine with their own config:
 *
 *   npm run build && npm run bench
 *
 * Prints a markdown report (machine, Node version, load average and every figure) and writes it
 * to reports/bench/benchmarks.md. Nothing here reaches the network: the stdio child gets a dummy
 * token and is only asked for tools/list, and every tool call goes to the in-process fake VRM.
 *
 * 1. Cold start: spawn `node dist/bin.js`, connect a client, first tools/list answered.
 * 2. Tool-call overhead: vrm_get_user_me through a real client, cache off, so every call runs the
 *    whole path (MCP, schema validation, limiter, HTTP core, DTO, sanitizer) against a fake VRM
 *    that answers at once; minus the fake's own time, measured by calling it directly.
 * 3. RSS of the stdio child after its first tools/list.
 * 4. tools/list size per toolset in tokens (characters / 4, as test/token-budget.test.ts).
 * 5. Fleet engine wall time on mock fleets of 1,000 and 5,000 sites. The clock is the manual
 *    test clock, so rate-limit waits take no real time: the figure is the engine's own cost.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { cpus, loadavg, release, totalmem, type } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { describe, expect, it } from "vitest";
import { TOOLSET_NAMES } from "../../src/toolsets.js";
import { listTools } from "../support/catalog.js";
import { connect } from "../support/clients.js";
import { loadFixture } from "../support/fixtures.js";
import { TEST_TOKEN, testServer } from "../support/server.js";
import { ENV as FLEET_ENV, mockFleet, siteOf, withFleet } from "../support-g/call.js";
import type { TestTransport } from "../support/clients.js";
import type { FakeReply, RecordedRequest } from "../support/fake-vrm.js";
import { structuredOf } from "../support/tool-error.js";

const ROOT = join(import.meta.dirname, "..", "..");
const BIN = join(ROOT, "dist", "bin.js");
const ALL = "all,widgets,location,admin-readonly";
const ME = loadFixture("users", "me");
const lines: string[] = [];

function quantile(sorted: readonly number[], q: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? Number.NaN;
}
const ms = (value: number) => `${value.toFixed(value < 10 ? 2 : 0)} ms`;
function summary(samples: number[]): { p50: number; p95: number; p99: number; mean: number } {
  const sorted = samples.toSorted((a, b) => a - b);
  const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
  return { p50: quantile(sorted, 0.5), p95: quantile(sorted, 0.95), p99: quantile(sorted, 0.99), mean };
}

async function coldStart(toolsets: string): Promise<{ ms: number; tools: number; rssMiB: number }> {
  const started = performance.now();
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [BIN],
    env: { PATH: process.env.PATH ?? "", VRM_TOKEN: "bench-dummy-token", VRM_TOOLSETS: toolsets, LOG_LEVEL: "warn" },
    stderr: "ignore"
  });
  const client = new Client({ name: "bench", version: "0.0.0" });
  await client.connect(transport);
  const { tools } = await client.listTools();
  const elapsed = performance.now() - started;
  const pid = transport.pid;
  const rssKiB =
    pid === null
      ? Number.NaN
      : Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim());
  await client.close();
  return { ms: elapsed, tools: tools.length, rssMiB: rssKiB / 1024 };
}

describe("benchmarks", () => {
  it("machine", () => {
    const cpu = cpus()[0]?.model ?? "unknown";
    lines.push(
      "## Machine",
      "",
      `- ${type()} ${release()}, ${cpu}, ${cpus().length} logical cores, ${Math.round(totalmem() / 2 ** 30)} GiB RAM`,
      `- Node ${process.version}`,
      `- Load average at start (1, 5, 15 min): ${loadavg()
        .map((value) => value.toFixed(1))
        .join(", ")}`,
      `- Date: ${new Date().toISOString().slice(0, 10)}`,
      ""
    );
  });

  it("cold start to first tools/list over stdio, and RSS", async () => {
    expect(existsSync(BIN), "run npm run build first").toBe(true);
    lines.push("## Cold start and memory (stdio, `node dist/bin.js`)", "");
    lines.push(
      "| Toolsets | Tools | Runs | p50 | p95 | RSS after first tools/list (median) |",
      "| --- | --- | --- | --- | --- | --- |"
    );
    for (const [label, toolsets] of [
      ["default (core, composites)", "core,composites"],
      ["all", ALL]
    ] as const) {
      await coldStart(toolsets); // warm the file system cache
      const runs: Awaited<ReturnType<typeof coldStart>>[] = [];
      for (let i = 0; i < 15; i += 1) runs.push(await coldStart(toolsets));
      const times = summary(runs.map((run) => run.ms));
      const rss = summary(runs.map((run) => run.rssMiB));
      lines.push(
        `| ${label} | ${runs[0]?.tools} | ${runs.length} | ${ms(times.p50)} | ${ms(times.p95)} | ${rss.p50.toFixed(1)} MiB |`
      );
    }
    lines.push("");
  }, 300_000);

  it("tool-call overhead against the fake VRM", async () => {
    // Baseline: the fake answering the same request directly.
    const probe = testServer({ VRM_TOKEN: TEST_TOKEN, VRM_CACHE: "0" });
    probe.fake.on("GET", "/users/me", { json: ME.body });
    const fakeSamples: number[] = [];
    for (let i = 0; i < 2000; i += 1) {
      const started = performance.now();
      await probe.fake.fetch("https://vrm.fake.test/v2/users/me", {
        headers: { "X-Authorization": `Token ${TEST_TOKEN}` }
      });
      fakeSamples.push(performance.now() - started);
    }
    const fakeCost = summary(fakeSamples).p50;
    lines.push("## Tool-call overhead (vrm_get_user_me, cache off, fake VRM)", "");
    lines.push(`Fake VRM's own time per request (p50): ${ms(fakeCost)}. Figures below are per call, minus that.`, "");
    lines.push("| Transport | Calls | p50 | p95 | p99 |", "| --- | --- | --- | --- | --- |");
    for (const transport of ["stdio", "http"] as TestTransport[]) {
      const server = testServer({ VRM_TOKEN: TEST_TOKEN, VRM_CACHE: "0" });
      server.fake.on("GET", "/users/me", { json: ME.body });
      const { client, close } = await connect(server.factory, "modern", transport);
      const samples: number[] = [];
      for (let i = 0; i < 1100; i += 1) {
        const started = performance.now();
        const result = await client.callTool({ name: "vrm_get_user_me", arguments: {} });
        const elapsed = performance.now() - started;
        expect(result.isError).not.toBe(true);
        if (i >= 100) samples.push(elapsed - fakeCost); // first 100 are warm-up
      }
      await close();
      const s = summary(samples);
      const label =
        transport === "stdio" ? "stdio (in-memory pipe)" : "HTTP, stateless (handler.fetch, one server per request)";
      lines.push(`| ${label} | ${samples.length} | ${ms(s.p50)} | ${ms(s.p95)} | ${ms(s.p99)} |`);
    }
    lines.push("");
  }, 300_000);

  it("tools/list tokens per toolset", async () => {
    const estimate = async (env: Record<string, string>) => Math.ceil(JSON.stringify(await listTools(env)).length / 4);
    lines.push("## tools/list size (tokens, estimated as characters / 4)", "");
    lines.push("| Toolset | Tools | Tokens |", "| --- | --- | --- |");
    const rows: [string, Record<string, string>][] = [
      ["default", {}],
      ...TOOLSET_NAMES.map((name): [string, Record<string, string>] => [name, { VRM_TOOLSETS: name }]),
      ["all", { VRM_TOOLSETS: ALL }]
    ];
    for (const [label, env] of rows) {
      const tools = await listTools(env);
      lines.push(`| ${label} | ${tools.length} | ${await estimate(env)} |`);
    }
    lines.push("");
  });

  it("fleet engine wall time on mock fleets", async () => {
    const NOW = Date.UTC(2026, 11, 7, 12);
    const NOW_S = NOW / 1000;
    const socOf = (idSite: number) => 5 + (idSite % 95);
    const statsReply = (request: RecordedRequest): FakeReply => ({
      json: { success: true, records: { bs: [[(NOW_S - 1800) * 1000, socOf(siteOf(request.path))]] }, totals: {} }
    });
    const ALARM_LOG = loadFixture("alarms", "alarm-log");
    lines.push("## Fleet engine (manual clock: rate-limit waits cost no real time)", "");
    lines.push("| Run | Sites | Calls (pages) | VRM requests | Wall time |", "| --- | --- | --- | --- | --- |");
    for (const size of [1000, 5000]) {
      const sites = mockFleet(size, NOW_S);
      const cases: { label: string; tool: string; args: Record<string, unknown>; admin: boolean }[] = [
        { label: "alarm summary (bulk list only)", tool: "vrm_fleet_alarm_summary", args: {}, admin: true },
        {
          label: "alarm summary with per-site alarm log",
          tool: "vrm_fleet_alarm_summary",
          args: { details: true, maxSeconds: 300 },
          admin: true
        },
        { label: "SoC overview, bulk search (admin token)", tool: "vrm_fleet_soc_overview", args: {}, admin: true },
        {
          label: "SoC overview, per-site stats (no admin)",
          tool: "vrm_fleet_soc_overview",
          args: { maxSeconds: 300 },
          admin: false
        }
      ];
      for (const run of cases) {
        const server = testServer(FLEET_ENV);
        server.clock.current = NOW;
        withFleet(server.fake, sites);
        server.fake.on("GET", /^\/installations\/\d+\/alarm-log$/, { json: ALARM_LOG.body });
        server.fake.on("GET", /^\/installations\/\d+\/stats$/, statsReply);
        if (run.admin) {
          server.fake.on("GET", "/installation-data-attributes", (request) => {
            const page = Number(request.query.get("page"));
            const count = Number(request.query.get("count"));
            const records = sites.slice((page - 1) * count, page * count).map((site) => ({
              idSite: site.idSite,
              description: site.name,
              lastTimestamp: NOW_S - 60,
              value_bs: String(socOf(site.idSite))
            }));
            return { json: { success: true, records, attributes: [{ idDataAttribute: 51, code: "bs" }] } };
          });
        } else {
          server.fake.on("GET", "/installation-data-attributes", {
            status: 403,
            json: { success: false, errors: "No admin rights" }
          });
        }
        const { client, close } = await connect(server.factory, "modern", "http");
        const started = performance.now();
        let cursor: string | undefined;
        let pages = 0;
        do {
          const result = await client.callTool({
            name: run.tool,
            arguments: { ...run.args, ...(cursor === undefined ? {} : { cursor }) }
          });
          expect(result.isError).not.toBe(true);
          const structured = structuredOf(result) as { data: { coverage: { nextCursor: string | null } } };
          cursor = structured.data.coverage.nextCursor ?? undefined;
          pages += 1;
        } while (cursor !== undefined && pages < 100);
        const elapsed = performance.now() - started;
        await close();
        lines.push(`| ${run.label} | ${size} | ${pages} | ${server.fake.requests.length} | ${ms(elapsed)} |`);
      }
    }
    lines.push("");
  }, 600_000);

  it("writes the report", () => {
    const report = `${lines.join("\n")}\n`;
    mkdirSync(join(ROOT, "reports", "bench"), { recursive: true });
    writeFileSync(join(ROOT, "reports", "bench", "benchmarks.md"), report);
    console.log(report);
  });
});
