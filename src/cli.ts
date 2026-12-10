/**
 * Command line entry. The only module (with src/config.ts) that touches process state: it reads
 * the environment once through getConfig, and everything below it receives values.
 *
 *   vrm-mcp [--demo]          start the server (stdio, or HTTP when MCP_TRANSPORT=http)
 *   vrm-mcp doctor [--demo]   check token, rights, sites and rate headroom; print the config
 *   vrm-mcp tools [--all]     list the tools this configuration exposes
 *   vrm-mcp --help | --version
 *
 * Startup errors are one line on stderr, without a stack trace.
 */
import { auditFileSink } from "./audit-file.js";
import { ConfigError, getConfig, redactConfig } from "./config.js";
import { createLogger } from "./log.js";
import { effectiveAnnotations } from "./registry.js";
import { buildToolHost, createServerFactory, createVrmClient, newMcpServer } from "./server.js";
import { UnknownToolError, selectTools } from "./toolsets.js";
import { startHttp } from "./transports/http.js";
import { createHttpServerFactory } from "./transports/http/factory.js";
import { startStdio } from "./transports/stdio.js";
import { PACKAGE_NAME, VERSION } from "./version.js";
import { isVrmError } from "./vrm/errors.js";
import { getMe } from "./vrm/endpoints/users.js";
import { createVrmRuntime } from "./vrm/http.js";
import type { Config, Env } from "./config.js";
import type { Logger } from "./log.js";
import type { ServerDeps } from "./server.js";
import type { HttpHandle } from "./transports/http.js";
import type { StdioHandle } from "./transports/stdio.js";
import type { TestOnlyOptions } from "./vrm/http.js";

export const HELP = `vrm-mcp ${VERSION}: MCP server for the Victron VRM API, read-only by default

Usage:
  vrm-mcp [--demo]           Start the MCP server (stdio; HTTP when MCP_TRANSPORT=http)
  vrm-mcp doctor [--demo]    Check token, rights, sites and rate headroom; print the config
  vrm-mcp tools [--all]      List the enabled tools (--all: every tool, enabled or not)
  vrm-mcp --help             Show this help
  vrm-mcp --version          Print the version

Options:
  --demo                     Use the public VRM demo account (same as VRM_DEMO=1)

Environment (see docs/CONFIGURATION.md):
  VRM_TOKEN                  VRM access token (VRM portal > Preferences > Integrations)
  VRM_TOKEN_KIND             Token (default) or Bearer (deprecated by Victron)
  VRM_TOOLSETS               Comma list; default core,composites; "all" adds every non-opt-in set
  VRM_TOOLS                  Exact allowlist of tool names (overrides VRM_TOOLSETS)
  VRM_ALLOWED_SITES          Comma list of site ids this server may read
  VRM_WRITE, VRM_WRITE_SITES Opt-in write tools for the listed sites, each change approved by a human
  VRM_DEMO, VRM_TIMEOUT_MS, VRM_CACHE, VRM_READ_ONLY, VRM_LOCATION_PRECISION, VRM_EXPOSE_PII,
  VRM_MAX_OUTPUT_BYTES, LOG_LEVEL, MCP_TRANSPORT, MCP_HTTP_HOST, MCP_HTTP_PORT,
  MCP_HTTP_ALLOWED_HOSTS, MCP_HTTP_AUTH_TOKEN, MCP_HTTP_CREDENTIAL_MODE, MCP_HTTP_BEHIND_TLS,
  MCP_HTTP_MAX_BODY_BYTES, MCP_HTTP_RATE_LIMIT, MCP_HTTP_DRAIN_TIMEOUT_MS,
  MCP_HTTP_ALLOW_UNAUTHENTICATED, VRM_WRITE_APPROVAL, VRM_WRITE_MAX_PER_HOUR, VRM_AUDIT_LOG
`;

export interface CliIo {
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
}

/** Seams for tests. Production uses the defaults. */
export interface CliDeps {
  readonly startStdio?: typeof startStdio;
  readonly startHttp?: typeof startHttp;
  readonly testOnly?: TestOnlyOptions;
  /** Called with the running handle so the caller can stop it (signals in production). */
  readonly onStarted?: (handle: StdioHandle | HttpHandle) => void;
}

export class UsageError extends Error {
  override readonly name = "UsageError";
}

type Command = "serve" | "doctor" | "tools" | "help" | "version";

interface Parsed {
  readonly command: Command;
  readonly demo: boolean;
  readonly all: boolean;
}

export function parseArgs(argv: readonly string[]): Parsed {
  let command: Command = "serve";
  let demo = false;
  let all = false;
  for (const arg of argv) {
    if (arg === "--help" || arg === "-h") command = "help";
    else if (arg === "--version" || arg === "-v") command = "version";
    else if (arg === "--demo") demo = true;
    else if (arg === "--all") all = true;
    else if ((arg === "doctor" || arg === "tools") && command === "serve") command = arg;
    else throw new UsageError(`unknown argument "${arg}" (try --help)`);
  }
  if (all && command !== "tools") throw new UsageError("--all only applies to the tools command");
  return { command, demo, all };
}

function deps(config: Config, logger: Logger, cli: CliDeps): ServerDeps {
  return {
    config,
    logger,
    runtime: createVrmRuntime(),
    ...(cli.testOnly === undefined ? {} : { testOnly: cli.testOnly })
  };
}

/** One line on what this configuration may change. */
export function describeWrites(config: Config): string {
  const { write } = config;
  if (!write.enabled) return "off (read-only)";
  return `on for site(s) ${write.sites.join(", ")}; approval: ${write.approval}; at most ${write.maxPerHour} per hour${
    write.auditLog === undefined ? "" : `; audit file ${write.auditLog}`
  }`;
}

function listTools(config: Config, logger: Logger, cli: CliDeps, all: boolean, io: CliIo): number {
  const serverDeps = deps(config, logger, cli);
  const host = buildToolHost(newMcpServer(), serverDeps, createVrmClient(serverDeps, createVrmRuntime()));
  const withAnnotations = host.queued.map((def) => ({ ...def, annotations: effectiveAnnotations(def) }));
  const enabled = new Set(
    selectTools(withAnnotations, { toolsets: config.toolsets, tools: config.tools, readOnly: config.readOnly }).map(
      (def) => def.name
    )
  );
  const rows = selectTools(withAnnotations, {
    toolsets: [...new Set(withAnnotations.map((def) => def.toolset))],
    tools: undefined,
    readOnly: false
  })
    .filter((def) => all || enabled.has(def.name))
    .map(
      (def) =>
        `${all ? (enabled.has(def.name) ? "* " : "  ") : ""}${def.name.padEnd(42)} ${def.toolset.padEnd(15)} ${def.title}`
    );
  io.stdout(`${rows.join("\n")}\n`);
  if (all) io.stdout(`\n* = enabled by the current configuration (${enabled.size} of ${rows.length})\n`);
  return 0;
}

/** One-line description of a failure for doctor output. */
export function describeFailure(error: unknown, withHint: boolean): string {
  if (!isVrmError(error)) return error instanceof Error ? error.message : String(error);
  return withHint ? `${error.message}. ${error.hint}` : error.message;
}

async function doctor(config: Config, logger: Logger, cli: CliDeps, io: CliIo): Promise<number> {
  const serverDeps = deps(config, logger, cli);
  const vrm = createVrmClient(serverDeps, createVrmRuntime());
  const line = (label: string, value: string) => {
    io.stdout(`${`${label}:`.padEnd(16)} ${value}\n`);
  };
  line("Version", `${PACKAGE_NAME} ${VERSION}`);
  line(
    "Credentials",
    config.demo
      ? "public VRM demo account (--demo)"
      : config.token === undefined
        ? "VRM_TOKEN not set"
        : `VRM_TOKEN set (${config.tokenKind})`
  );
  let healthy = true;
  try {
    const me = (await getMe(vrm)).data.user;
    line("Account", `${me.name} (idUser ${me.id}, access level ${String(me.accessLevel ?? "unknown")})`);
    const sites = await vrm.request<{ records?: { idSite?: unknown; name?: unknown }[] }>({
      route: "users.installations",
      params: { idUser: me.id }
    });
    const records = Array.isArray(sites.data.records) ? sites.data.records : [];
    line(
      "Sites",
      `${records.length} readable${
        records.length > 0
          ? `: ${records
              .slice(0, 5)
              .map((r) => `${String(r.name)} (${String(r.idSite)})`)
              .join(", ")}`
          : ""
      }`
    );
    const first = records[0]?.idSite;
    if (typeof first === "number") {
      try {
        await vrm.request({ route: "installations.systemOverview", params: { idSite: first } });
        line("Rights", `system overview of site ${first}: ok`);
      } catch (error) {
        line("Rights", `system overview of site ${first}: ${describeFailure(error, false)}`);
      }
    }
  } catch (error) {
    healthy = false;
    line("Account", describeFailure(error, true));
  }
  line("Rate headroom", `${await vrm.rateHeadroom()} of 200 requests available now`);
  line("Writes", describeWrites(config));
  io.stdout(`Effective configuration:\n${JSON.stringify(redactConfig(config), null, 2)}\n`);
  return healthy ? 0 : 1;
}

async function serve(config: Config, logger: Logger, cli: CliDeps): Promise<number> {
  const http = config.transport === "http";
  const auditLog = config.write.auditLog;
  const factory = (http ? createHttpServerFactory : createServerFactory)({
    ...deps(config, logger, cli),
    ...(auditLog === undefined ? {} : { auditSink: auditFileSink(auditLog) })
  });
  factory(); // Fail fast on configuration problems (for example an unknown VRM_TOOLS name).
  if (http) {
    const handle = await (cli.startHttp ?? startHttp)(factory, config.http, { logger });
    logger.info("VRM MCP server listening", { url: handle.url, demo: config.demo, writes: describeWrites(config) });
    cli.onStarted?.(handle);
  } else {
    const handle = (cli.startStdio ?? startStdio)(factory, {
      onerror: (error) => {
        logger.error("stdio error", { error });
      }
    });
    logger.info("VRM MCP server running on stdio", { demo: config.demo, writes: describeWrites(config) });
    cli.onStarted?.(handle);
  }
  return 0;
}

/** Runs the CLI. Returns the process exit code; never throws. */
export async function runCli(argv: readonly string[], env: Env, io: CliIo, cli: CliDeps = {}): Promise<number> {
  try {
    const args = parseArgs(argv);
    if (args.command === "help") {
      io.stdout(HELP);
      return 0;
    }
    if (args.command === "version") {
      io.stdout(`${VERSION}\n`);
      return 0;
    }
    const { config, warnings } = getConfig(args.demo ? { ...env, VRM_DEMO: "1" } : env);
    const logger = createLogger({
      level: config.logLevel,
      sink: (text) => {
        io.stderr(`${text}\n`);
      },
      secrets: config.token === undefined ? [] : [config.token]
    });
    for (const warning of warnings) logger.warn(warning);
    if (args.command === "tools") return listTools(config, logger, cli, args.all, io);
    if (args.command === "doctor") return await doctor(config, logger, cli, io);
    return await serve(config, logger, cli);
  } catch (error) {
    const known = error instanceof ConfigError || error instanceof UsageError || error instanceof UnknownToolError;
    const message = error instanceof Error ? error.message : String(error);
    io.stderr(`vrm-mcp: ${message.split("\n", 1)[0] as string}\n`);
    return known ? 2 : 1;
  }
}

/** The slice of `process` main() needs; injectable for tests. */
export interface ProcessLike {
  readonly argv: readonly string[];
  readonly env: Env;
  readonly stdout: { write(text: string): unknown };
  readonly stderr: { write(text: string): unknown };
  exitCode?: number | string | null | undefined;
  once(event: "SIGINT" | "SIGTERM", listener: () => void): unknown;
  exit(code?: number): never;
}

/** Process entry used by bin.ts: wires argv, env, stdio and shutdown signals. */
export async function main(proc: ProcessLike = process, cli: Omit<CliDeps, "onStarted"> = {}): Promise<void> {
  const code = await runCli(
    proc.argv.slice(2),
    proc.env,
    { stdout: (text) => proc.stdout.write(text), stderr: (text) => proc.stderr.write(text) },
    {
      ...cli,
      onStarted: (handle) => {
        const stop = () => {
          void handle.close().finally(() => proc.exit(0));
        };
        proc.once("SIGINT", stop);
        proc.once("SIGTERM", stop);
      }
    }
  );
  if (code !== 0) proc.exitCode = code;
}
