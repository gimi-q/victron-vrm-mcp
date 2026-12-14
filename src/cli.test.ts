import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ManualClock } from "../test/support/clock.js";
import { FAKE_BASE_URLS, FakeVrm } from "../test/support/fake-vrm.js";
import { loadFixture } from "../test/support/fixtures.js";
import { HELP, describeFailure, describeWrites, main, parseArgs, runCli } from "./cli.js";
import { parseConfig } from "./config.js";
import { VrmError } from "./vrm/errors.js";
import { VERSION } from "./version.js";
import type { CliDeps, ProcessLike } from "./cli.js";
import type { Env } from "./config.js";

const TOKEN = "cli-token-0123456789";

function io() {
  const out: string[] = [];
  const err: string[] = [];
  return {
    io: { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) },
    out: () => out.join(""),
    err: () => err.join("")
  };
}

async function run(argv: string[], env: Env = { VRM_TOKEN: TOKEN }, deps: CliDeps = {}) {
  const captured = io();
  const code = await runCli(argv, env, captured.io, deps);
  return { code, out: captured.out(), err: captured.err() };
}

const handle = () => ({ close: vi.fn(() => Promise.resolve()), url: "http://127.0.0.1:1/mcp" });

describe("parseArgs", () => {
  it("parses commands and flags", () => {
    expect(parseArgs([])).toEqual({ command: "serve", demo: false, all: false });
    expect(parseArgs(["--demo"])).toEqual({ command: "serve", demo: true, all: false });
    expect(parseArgs(["tools", "--all"])).toEqual({ command: "tools", demo: false, all: true });
    expect(parseArgs(["doctor", "--demo"])).toEqual({ command: "doctor", demo: true, all: false });
    expect(parseArgs(["-h"]).command).toBe("help");
    expect(parseArgs(["-v"]).command).toBe("version");
  });

  it("rejects unknown arguments, a second command and misplaced --all", () => {
    expect(() => parseArgs(["serve"])).toThrow('unknown argument "serve" (try --help)');
    expect(() => parseArgs(["tools", "doctor"])).toThrow('unknown argument "doctor"');
    expect(() => parseArgs(["--all"])).toThrow("--all only applies to the tools command");
  });
});

describe("runCli basics", () => {
  it("prints help and version", async () => {
    expect(await run(["--help"])).toEqual({ code: 0, out: HELP, err: "" });
    expect(await run(["--version"])).toEqual({ code: 0, out: `${VERSION}\n`, err: "" });
    expect(HELP).toContain("vrm-mcp doctor");
  });

  it.each([
    [["--nope"], {}, 'vrm-mcp: unknown argument "--nope" (try --help)\n'],
    [
      [],
      { VRM_TIMEOUT_MS: "abc" },
      "vrm-mcp: Invalid configuration: VRM_TIMEOUT_MS must be an integer from 1000 to 120000\n"
    ],
    [
      ["tools"],
      { VRM_TOOLS: "vrm_typo" },
      'vrm-mcp: Unknown tool in VRM_TOOLS: vrm_typo. Run "vrm-mcp tools --all" to list names.\n'
    ],
    [
      [],
      { VRM_TOOLS: "vrm_typo" },
      'vrm-mcp: Unknown tool in VRM_TOOLS: vrm_typo. Run "vrm-mcp tools --all" to list names.\n'
    ]
  ])("fails %j %j with one line and exit code 2", async (argv, env, message) => {
    const result = await run(argv, env);
    expect(result).toEqual({ code: 2, out: "", err: message });
  });

  it("reports unexpected startup errors on one line, without a stack, exit code 1", async () => {
    const boom = Object.assign(new Error("listen EACCES 0.0.0.0:80\n    at Server.listen (node:net:1)"), {});
    const result = await run(
      [],
      { VRM_TOKEN: TOKEN, MCP_TRANSPORT: "http" },
      { startHttp: () => Promise.reject(boom) }
    );
    expect(result.code).toBe(1);
    expect(result.err.trimEnd().split("\n").at(-1)).toBe("vrm-mcp: listen EACCES 0.0.0.0:80");
    expect(result.err).not.toContain("at Server.listen");
  });

  it("reports non-Error throws too", async () => {
    const result = await run(
      [],
      { VRM_TOKEN: TOKEN, MCP_TRANSPORT: "http" },
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- a non-Error rejection is the case under test
      { startHttp: () => Promise.reject("weird") }
    );
    expect(result.err.trimEnd().split("\n").at(-1)).toBe("vrm-mcp: weird");
  });
});

describe("tools command", () => {
  it("lists the enabled tools with toolset and title", async () => {
    const { code, out } = await run(["tools"], {});
    expect(code).toBe(0);
    const names = out
      .trim()
      .split("\n")
      .map((line) => line.split(/\s+/)[0]);
    expect(names).toEqual([
      "vrm_capabilities",
      "vrm_find_site_id",
      "vrm_get_installation_tags",
      "vrm_get_system_overview",
      "vrm_get_user_me",
      "vrm_list_installations",
      "vrm_search_user_installations",
      "vrm_get_energy_summary",
      "vrm_get_live_status",
      "vrm_site_health_check"
    ]);
    expect(out).toMatch(/^vrm_get_user_me\s+core\s+Get my VRM account$/m);
  });

  it("--all lists every tool and marks the enabled ones", async () => {
    const { out } = await run(["tools", "--all"], { VRM_TOOLSETS: "stats" });
    expect(out).toMatch(/^\* vrm_get_stats\s+stats/m);
    expect(out).toMatch(/^ {2}vrm_get_user_me\s+core/m);
    expect(out).toMatch(/^ {2}vrm_get_widget\s+widgets/m);
    expect(out).toMatch(/^ {2}vrm_set_favorite\s+write/m);
    expect(out).toContain("* = enabled by the current configuration (2 of 44)");
  });

  it("works with --demo and logs config warnings to stderr", async () => {
    const { code, err } = await run(["tools", "--demo"], { VRM_TOKEN: TOKEN, LOG_LEVEL: "warn" });
    expect(code).toBe(0);
    expect(JSON.parse(err.trim())).toMatchObject({
      level: "warn",
      msg: "VRM_DEMO is on, so VRM_TOKEN is ignored and the public VRM demo account is used."
    });
  });
});

describe("serve", () => {
  it("starts stdio by default and hands the handle back", async () => {
    const started = handle();
    const startStdio = vi.fn(() => started);
    const onStarted = vi.fn();
    const { code, err, out } = await run([], { VRM_TOKEN: TOKEN }, { startStdio, onStarted });
    expect(code).toBe(0);
    expect(out).toBe("");
    expect(startStdio).toHaveBeenCalledOnce();
    expect(onStarted).toHaveBeenCalledWith(started);
    expect(JSON.parse(err.trim())).toMatchObject({
      level: "info",
      msg: "VRM MCP server running on stdio",
      demo: false
    });
    expect(err).not.toContain(TOKEN);
  });

  it("serves with writes on: says so in the startup line and opens the audit file first", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vrm-cli-audit-"));
    try {
      const file = join(dir, "audit.log");
      const startStdio = vi.fn(() => handle());
      const env = { VRM_TOKEN: TOKEN, VRM_WRITE: "1", VRM_WRITE_SITES: "7", VRM_AUDIT_LOG: file };
      const { code, err } = await run([], env, { startStdio });
      expect(code).toBe(0);
      expect(existsSync(file)).toBe(true);
      expect(JSON.parse(err.trim().split("\n").at(-1) ?? "")).toMatchObject({
        msg: "VRM MCP server running on stdio",
        writes: `on for site(s) 7; approval: elicitation; at most 20 per hour; audit file ${file}`
      });
      const bad = await run([], { ...env, VRM_AUDIT_LOG: join(dir, "missing", "audit.log") }, { startStdio });
      expect(bad.code).toBe(2);
      expect(bad.err).toMatch(/^vrm-mcp: Invalid configuration: VRM_AUDIT_LOG .* cannot be opened for appending/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("describes the write setting in one line", () => {
    const config = (env: Record<string, string>) => parseConfig(env).config;
    expect(describeWrites(config({}))).toBe("off (read-only)");
    expect(describeWrites(config({ VRM_WRITE: "1", VRM_WRITE_SITES: "1,2", VRM_WRITE_APPROVAL: "host" }))).toBe(
      "on for site(s) 1, 2; approval: host; at most 20 per hour"
    );
  });

  it("logs stdio errors through the logger", async () => {
    let onerror: ((error: Error) => void) | undefined;
    const captured = io();
    await runCli([], { VRM_TOKEN: TOKEN }, captured.io, {
      startStdio: (_factory, options) => {
        onerror = options?.onerror;
        return handle();
      }
    });
    onerror?.(new Error(`broken pipe ${TOKEN}`));
    expect(captured.err()).toMatch(/"level":"error","msg":"stdio error"/);
    expect(captured.err()).not.toContain(TOKEN);
  });

  it("starts HTTP when MCP_TRANSPORT=http", async () => {
    const startHttp = vi.fn(() => Promise.resolve(handle()));
    const { code, err } = await run(["--demo"], { MCP_TRANSPORT: "http", MCP_HTTP_PORT: "4321" }, { startHttp });
    expect(code).toBe(0);
    expect(startHttp).toHaveBeenCalledWith(
      expect.any(Function),
      {
        host: "127.0.0.1",
        port: 4321,
        allowedHosts: [],
        authToken: undefined,
        credentialMode: "operator",
        behindTls: false,
        maxBodyBytes: 1_048_576,
        rateLimitPerMinute: 300,
        drainTimeoutMs: 10_000,
        allowUnauthenticated: false
      },
      { logger: expect.objectContaining({ info: expect.any(Function) }) }
    );
    expect(JSON.parse(err.trim())).toMatchObject({
      msg: "VRM MCP server listening",
      url: "http://127.0.0.1:1/mcp",
      demo: true
    });
  });

  it("uses the real transports by default", async () => {
    const port = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address() as { port: number };
        probe.close(() => {
          resolve(free);
        });
      });
    });
    const handles: { close(): Promise<void> }[] = [];
    const http = await run(
      [],
      { MCP_TRANSPORT: "http", MCP_HTTP_PORT: String(port), LOG_LEVEL: "silent" },
      { onStarted: (h) => handles.push(h) }
    );
    const stdio = await run([], { LOG_LEVEL: "silent" }, { onStarted: (h) => handles.push(h) });
    expect([http.code, stdio.code]).toEqual([0, 0]);
    expect(handles).toHaveLength(2);
    for (const h of handles) await h.close();
  });
});

describe("doctor", () => {
  const ME = loadFixture("users", "me").body;

  function doctorDeps(fake: FakeVrm): CliDeps {
    return { testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS, clock: new ManualClock(), random: () => 0 } };
  }

  it("checks the account, sites, rights and rate headroom and prints the redacted config", async () => {
    const fake = new FakeVrm()
      .on("GET", "/users/me", { json: ME })
      .on("GET", "/users/22/installations", {
        json: { success: true, records: [{ idSite: 151734, name: "35ft Yacht" }] }
      })
      .on("GET", "/installations/151734/system-overview", { json: { success: true, records: {} } });
    const { code, out, err } = await run(["doctor"], { VRM_TOKEN: TOKEN, LOG_LEVEL: "silent" }, doctorDeps(fake));
    expect(code).toBe(0);
    expect(err).toBe("");
    expect(out).toContain("Credentials:     VRM_TOKEN set (Token)");
    expect(out).toContain("Account:         Demo User (idUser 22, access level 0)");
    expect(out).toContain("Sites:           1 readable: 35ft Yacht (151734)");
    expect(out).toContain("Rights:          system overview of site 151734: ok");
    expect(out).toContain("Rate headroom:   197 of 200 requests available now");
    expect(out).toContain('"token": "<redacted>"');
    expect(out).not.toContain(TOKEN);
  });

  it("reports missing rights on a site without failing", async () => {
    const fake = new FakeVrm()
      .on("GET", "/users/me", { json: { success: true, user: { id: 5, name: "N" } } })
      .on("GET", "/users/5/installations", { json: { success: true, records: [{ idSite: 9, name: "S" }] } })
      .on("GET", "/installations/9/system-overview", { status: 403, json: { errors: "no" } });
    const { code, out } = await run(["doctor"], { VRM_TOKEN: TOKEN }, doctorDeps(fake));
    expect(code).toBe(0);
    expect(out).toContain("Account:         N (idUser 5, access level unknown)");
    expect(out).toContain(
      "Rights:          system overview of site 9: The token lacks rights on this site (HTTP 403): no"
    );
  });

  it("handles zero sites and odd installation payloads", async () => {
    const fake = new FakeVrm()
      .on("GET", "/users/me", { json: ME })
      .on("GET", "/users/22/installations", { json: { success: true, records: "nope" } });
    const { out } = await run(["doctor"], { VRM_TOKEN: TOKEN }, doctorDeps(fake));
    expect(out).toContain("Sites:           0 readable\n");
    expect(out).not.toContain("Rights:");
  });

  it("skips the rights check when the first site has no numeric id", async () => {
    const fake = new FakeVrm()
      .on("GET", "/users/me", { json: ME })
      .on("GET", "/users/22/installations", { json: { success: true, records: [{ name: "x" }] } });
    const { out } = await run(["doctor"], { VRM_TOKEN: TOKEN }, doctorDeps(fake));
    expect(out).not.toContain("Rights:");
  });

  it("fails with the hint when there is no token", async () => {
    const { code, out } = await run(["doctor"], {}, doctorDeps(new FakeVrm()));
    expect(code).toBe(1);
    expect(out).toContain("Credentials:     VRM_TOKEN not set");
    expect(out).toMatch(/Account:\s+VRM_TOKEN is not set: .*--demo/);
  });

  it("works against the demo account", async () => {
    const fake = new FakeVrm()
      .withDemoLogin()
      .on("GET", "/users/me", { json: ME })
      .on("GET", "/users/22/installations", { json: { success: true, records: [] } });
    const { code, out } = await run(["doctor", "--demo"], {}, doctorDeps(fake));
    expect(code).toBe(0);
    expect(out).toContain("Credentials:     public VRM demo account (--demo)");
    fake.assertNoTokenLeak(out);
  });

  it("reports a non-VRM failure as text", async () => {
    const broken: CliDeps = {
      testOnly: {
        fetch: () =>
          Promise.resolve(new Response("{}", { status: 200, headers: { "content-type": "application/json" } })),
        baseUrls: FAKE_BASE_URLS
      }
    };
    const { code, out } = await run(["doctor"], { VRM_TOKEN: TOKEN }, broken);
    expect(code).toBe(1);
    expect(out).toMatch(/Account:\s+VRM sent a response this server cannot read/);
  });
});

describe("describeFailure", () => {
  it("describes VRM errors with or without the hint, and anything else plainly", () => {
    const error = new VrmError("not_found", { hint: "look elsewhere" });
    expect(describeFailure(error, true)).toBe("VRM has no such resource (HTTP 404). look elsewhere");
    expect(describeFailure(error, false)).toBe("VRM has no such resource (HTTP 404)");
    expect(describeFailure(new Error("plain"), true)).toBe("plain");
    expect(describeFailure(42, false)).toBe("42");
  });
});

describe("main", () => {
  function fakeProcess(argv: string[], env: Env = {}) {
    const listeners = new Map<string, () => void>();
    const out: string[] = [];
    const proc: ProcessLike & { exited: number | undefined } = {
      argv: ["node", "vrm-mcp", ...argv],
      env,
      stdout: { write: (t: string) => out.push(t) },
      stderr: { write: () => true },
      exitCode: undefined,
      exited: undefined,
      once: (event, listener) => listeners.set(event, listener),
      exit: ((code?: number) => {
        proc.exited = code;
      }) as ProcessLike["exit"]
    };
    return { proc, listeners, out };
  }

  it("prints and leaves the exit code alone on success", async () => {
    const { proc, out } = fakeProcess(["--version"]);
    await main(proc);
    expect(out.join("")).toBe(`${VERSION}\n`);
    expect(proc.exitCode).toBeUndefined();
  });

  it("sets the exit code on failure", async () => {
    const { proc } = fakeProcess(["--bogus"]);
    await main(proc);
    expect(proc.exitCode).toBe(2);
  });

  it("closes the server and exits 0 on SIGTERM or SIGINT", async () => {
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      const { proc, listeners } = fakeProcess([], { LOG_LEVEL: "silent" });
      const started = handle();
      await main(proc, { startStdio: () => started });
      listeners.get(signal)?.();
      await vi.waitFor(() => {
        expect(proc.exited).toBe(0);
      });
      expect(started.close).toHaveBeenCalledOnce();
    }
  });
});
