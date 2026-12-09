/**
 * End to end against the built package: `node dist/bin.js` as a child process, the way MCP
 * clients run it. No VRM token, so no network: this proves the server boots, lists tools and
 * answers calls with an actionable error, over both protocol eras, with a clean stdout.
 * Also runs MCP Inspector --strict against the binary.
 */
import { execFile, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { beforeAll, describe, expect, it } from "vitest";
import { VERSION } from "../../src/version.js";
import { newClient } from "../support/clients.js";
import type { Era } from "../support/clients.js";
import { structuredOf } from "../support/tool-error.js";

const ROOT = join(import.meta.dirname, "..", "..");
const BIN = join(ROOT, "dist", "bin.js");
const run = promisify(execFile);
const ENV = { PATH: process.env.PATH ?? "", LOG_LEVEL: "warn" };
const DIST = join(ROOT, "dist");
/** A module left behind by an earlier build whose source is gone (the old dist/legacy case). */
const STALE = join(DIST, "removed-module", "orphan.js");

beforeAll(() => {
  mkdirSync(join(STALE, ".."), { recursive: true });
  writeFileSync(STALE, "export {};\n");
  const build = spawnSync("npm", ["run", "build", "--silent"], { cwd: ROOT, encoding: "utf8" });
  expect(build.status, build.stderr).toBe(0);
}, 120_000);

describe.each(["modern", "legacy"] as const)("dist/bin.js over stdio, %s client", (era: Era) => {
  it("boots without VRM_TOKEN, lists tools and returns an actionable error for new-core and legacy tools", async () => {
    const client = newClient(era);
    await client.connect(
      new StdioClientTransport({ command: process.execPath, args: [BIN], env: ENV, stderr: "ignore" })
    );
    try {
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name)).toContain("vrm_get_user_me");
      for (const name of ["vrm_get_user_me", "vrm_list_installations"]) {
        const result = await client.callTool({ name, arguments: name === "vrm_get_user_me" ? {} : { idUser: 1 } });
        expect(result.isError).toBe(true);
        expect((result.content as { text: string }[])[0]?.text).toMatch(/VRM_TOKEN is not set[\s\S]*--demo/);
        expect(structuredOf(result)).toMatchObject({ error: { code: "auth", retryable: false } });
      }
    } finally {
      await client.close();
    }
  });
});

describe("dist/bin.js process behaviour", () => {
  it("writes only JSON-RPC to stdout", async () => {
    const child = spawn(process.execPath, [BIN], {
      env: { ...ENV, LOG_LEVEL: "debug" },
      stdio: ["pipe", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    const messages = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "raw", version: "0" } }
      },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 2, method: "tools/list" }
    ];
    child.stdin.write(messages.map((m) => JSON.stringify(m)).join("\n") + "\n");
    await new Promise<void>((resolve) => {
      child.stdout.on("data", () => {
        if (stdout.includes('"id":2')) resolve();
      });
    });
    child.stdin.end();
    await new Promise((resolve) => child.on("close", resolve));
    const lines = stdout.split("\n").filter((line) => line.trim() !== "");
    // Exactly the two responses (initialize, tools/list), nothing else on stdout.
    expect(lines.map((line) => (JSON.parse(line) as { jsonrpc: string; id: number }).id)).toEqual([1, 2]);
    for (const line of lines) expect(JSON.parse(line)).toHaveProperty("jsonrpc", "2.0");
    expect(stderr).toContain('"msg":"VRM MCP server running on stdio"');
  }, 30_000);

  it("prints the version and fails configuration errors on one line", async () => {
    expect((await run(process.execPath, [BIN, "--version"])).stdout).toBe(`${VERSION}\n`);
    const failure = await run(process.execPath, [BIN], { env: { ...ENV, VRM_TIMEOUT_MS: "nope" } }).catch(
      (error: unknown) => error as { code: number; stderr: string }
    );
    expect(failure).toMatchObject({
      code: 2,
      stderr: "vrm-mcp: Invalid configuration: VRM_TIMEOUT_MS must be an integer from 1000 to 120000\n"
    });
  });

  it("passes MCP Inspector --strict with zero warnings, all toolsets enabled", async () => {
    const inspector = join(ROOT, "node_modules", ".bin", "inspector");
    const { stdout, stderr } = await run(
      inspector,
      [
        "--cli",
        "-e",
        "VRM_TOKEN=dummy",
        "-e",
        "VRM_TOOLSETS=all,widgets,location,admin-readonly",
        "-e",
        "LOG_LEVEL=silent",
        process.execPath,
        BIN,
        "--method",
        "tools/list",
        "--strict"
      ],
      { cwd: ROOT, maxBuffer: 16 * 1024 * 1024 }
    );
    expect(stderr).not.toMatch(/warning|error/i);
    expect((JSON.parse(stdout) as { tools: unknown[] }).tools).toHaveLength(34);
  }, 120_000);
});

describe("npm run build output", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? files(join(dir, entry.name)) : [join(dir, entry.name)]
    );

  it("starts from a clean dist/, so a module whose source was removed is not packed", () => {
    expect(existsSync(STALE)).toBe(false);
  });

  it("has a src/ counterpart for every emitted file", () => {
    const emitted = files(DIST).map((file) => relative(DIST, file));
    expect(emitted).toContain("bin.js");
    const orphans = emitted.filter((file) => {
      const source = file.replace(/(\.d)?\.(js|ts)(\.map)?$/, ".ts");
      return source === file || !existsSync(join(ROOT, "src", source));
    });
    expect(orphans).toEqual([]);
  });
});
