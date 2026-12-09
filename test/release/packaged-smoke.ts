/**
 * Packaged-artifact smoke: what a user gets from `npm install`, not what the repository holds.
 *
 *   npm run build && node test/release/packaged-smoke.ts [--live]
 *
 * 1. npm pack, then install the tarball into an empty temp project (production dependencies only).
 * 2. The installed entry point: --version matches package.json; `tools` lists the default toolset.
 * 3. Over stdio with an MCP client: tools/list, then one tool call. Without --live the call runs
 *    without a token and must return the actionable auth error. With --live it runs in demo mode
 *    (VRM_DEMO=1, the public demo account; read-only) and must return data with meta.demo true;
 *    `doctor --demo` runs too.
 * Prints one line per check and exits non-zero on the first failure.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const ROOT = join(import.meta.dirname, "..", "..");

/** structuredContent, or for an isError result the `{ error }` of its JSON text block. Inlined:
 * plain `node` runs this file, so it cannot import the repository's .ts sources. */
function structuredOf(result: { structuredContent?: unknown; isError?: unknown; content?: unknown }): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  if (result.isError !== true || !Array.isArray(result.content)) return undefined;
  for (const block of result.content as { type?: string; text?: string }[]) {
    if (block.type === "text" && block.text?.startsWith('{"error":') === true) return JSON.parse(block.text) as unknown;
  }
  return undefined;
}
const live = process.argv.includes("--live");
const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { name: string; version: string };
const work = mkdtempSync(join(tmpdir(), "vrm-packaged-"));
/** The caller's environment minus any VRM credentials, so the offline run never reaches VRM. */
const { VRM_TOKEN: _token, VRM_DEMO: _demo, ...inherited } = process.env;
const env: Record<string, string> = {
  ...Object.fromEntries(Object.entries(inherited).filter((entry): entry is [string, string] => entry[1] !== undefined)),
  LOG_LEVEL: "warn"
};
/** npm is npm.cmd on Windows, which execFile only runs through a shell. */
const npm = (args: string[], cwd: string) =>
  execFileSync("npm", args, { cwd, encoding: "utf8", shell: process.platform === "win32" });

function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail === "" ? "" : `: ${detail}`}`);
  if (!ok) throw new Error(`packaged smoke failed: ${name}`);
}

try {
  const tarball = npm(["pack", "--silent", "--pack-destination", work], ROOT).trim().split("\n").at(-1) ?? "";
  check("npm pack", tarball.endsWith(".tgz"), tarball);
  const project = join(work, "project");
  mkdirSync(project);
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "smoke", version: "0.0.0", private: true }));
  npm(["install", "--no-audit", "--no-fund", "--omit=dev", join(work, tarball)], project);
  const entry = join(project, "node_modules", ...pkg.name.split("/"), "dist", "bin.js");

  const run = (...args: string[]) => execFileSync(process.execPath, [entry, ...args], { env, encoding: "utf8" });
  const version = run("--version").trim();
  check("--version", version === pkg.version, version);
  const tools = run("tools").trim().split("\n");
  check("tools (default toolsets)", tools.length > 0 && tools[0]?.startsWith("vrm_") === true, `${tools.length} tools`);

  if (live) {
    const doctor = run("doctor", "--demo");
    check("doctor --demo", /Sites:\s+\d+ readable/.test(doctor), /Sites:.*/.exec(doctor)?.[0].slice(0, 60) ?? "");
  }

  const client = new Client({ name: "packaged-smoke", version: "0.0.0" });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: live ? { ...env, VRM_DEMO: "1" } : env,
      stderr: "ignore"
    })
  );
  try {
    const listed = await client.listTools();
    check("stdio tools/list", listed.tools.length === tools.length, `${listed.tools.length} tools`);
    const result = await client.callTool({ name: "vrm_get_user_me", arguments: {} });
    const structured = structuredOf(result) as { meta?: { demo?: boolean }; error?: { code?: string } };
    if (live) check("stdio demo call vrm_get_user_me", result.isError !== true && structured.meta?.demo === true);
    else
      check(
        "stdio call without a token is an auth error",
        result.isError === true && structured.error?.code === "auth"
      );
  } finally {
    await client.close();
  }
  console.log(`packaged smoke passed (${live ? "live demo" : "offline"})`);
} finally {
  rmSync(work, { recursive: true, force: true });
}
