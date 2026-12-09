/**
 * .mcpb bundle smoke: start the server from an unpacked bundle exactly as a bundle host does.
 *
 *   node test/release/mcpb-smoke.ts <bundle.mcpb> [--live]
 *
 * Unzips the bundle into a temp dir, reads its manifest.json, substitutes ${__dirname} and
 * ${user_config.*} in server.mcp_config the way Claude Desktop does (an unset option becomes its
 * default, or an empty string), then over stdio: tools/list and one tool call. Offline, the call
 * has no token and must return the actionable auth error; with --live, demo mode is switched on
 * through the bundle's own user_config and the call must return demo data.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import * as z from "zod";
import { structuredOf } from "../support/tool-error.js";

const Manifest = z.object({
  version: z.string(),
  server: z.object({
    mcp_config: z.object({ command: z.string(), args: z.array(z.string()), env: z.record(z.string(), z.string()) })
  }),
  user_config: z.record(z.string(), z.object({ default: z.union([z.string(), z.boolean(), z.number()]).optional() }))
});

const bundle = process.argv[2];
const live = process.argv.includes("--live");
if (!bundle?.endsWith(".mcpb")) {
  console.error("usage: node test/release/mcpb-smoke.ts <bundle.mcpb> [--live]");
  process.exit(2);
}

function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail === "" ? "" : `: ${detail}`}`);
  if (!ok) throw new Error(`mcpb smoke failed: ${name}`);
}

const dir = mkdtempSync(join(tmpdir(), "vrm-mcpb-"));
try {
  execFileSync("unzip", ["-q", resolve(bundle), "-d", dir]);
  const manifest = Manifest.parse(JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")));
  const values: Record<string, string> = Object.fromEntries(
    Object.entries(manifest.user_config).map(([key, option]) => [key, String(option.default ?? "")])
  );
  if (live) values.demo = "true";
  const substitute = (value: string) =>
    value
      .replaceAll("${__dirname}", dir)
      .replace(/\$\{user_config\.([a-z_]+)\}/g, (_match, key: string) => values[key] ?? "");
  const { command, args, env } = manifest.server.mcp_config;
  const client = new Client({ name: "mcpb-smoke", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: command === "node" ? process.execPath : command,
      args: args.map(substitute),
      env: {
        PATH: process.env.PATH ?? "",
        LOG_LEVEL: "warn",
        ...Object.fromEntries(Object.entries(env).map(([name, value]) => [name, substitute(value)]))
      },
      stderr: "ignore"
    })
  );
  try {
    check("server version", client.getServerVersion()?.version === manifest.version, manifest.version);
    const { tools } = await client.listTools();
    check("tools/list", tools.length > 0, `${tools.length} tools`);
    const result = await client.callTool({ name: "vrm_get_user_me", arguments: {} });
    const structured = structuredOf(result) as { meta?: { demo?: boolean }; error?: { code?: string } };
    if (live) check("demo call vrm_get_user_me", result.isError !== true && structured.meta?.demo === true);
    else check("call without a token is an auth error", result.isError === true && structured.error?.code === "auth");
  } finally {
    await client.close();
  }
  console.log(`mcpb smoke passed (${live ? "live demo" : "offline"})`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
