/**
 * Configuration of the hosted Cloudflare Worker, read from its environment bindings.
 *
 * The shared settings (toolsets, timeouts, log level, rate limit, body limit) go through
 * parseConfig, so they mean the same thing as for the Node server. Worker-only settings:
 *
 * - MCP_PUBLIC_HOSTNAME (required): the one hostname the Worker answers to, for example
 *   vrm-mcp.example.workers.dev. Host must equal it (optionally with :443).
 * - MCP_ALLOWED_ORIGINS (optional): comma list of extra https origins allowed to call from a
 *   browser. `https://<MCP_PUBLIC_HOSTNAME>` is always allowed; requests without Origin are fine.
 *
 * The Worker is multi-tenant and stores nothing, so an operator credential in its environment
 * (VRM_TOKEN, VRM_DEMO, MCP_HTTP_AUTH_TOKEN) is a deployment mistake and refuses to start. So is
 * the write tier (VRM_WRITE, VRM_WRITE_SITES): the hosted Worker stays read-only (ADR-012).
 *
 * Runtime-agnostic: no Node imports.
 */
import { ConfigError, parseConfig } from "../config.js";
import type { Config, Env } from "../config.js";

export interface WorkerConfig {
  readonly config: Config;
  readonly hostname: string;
  readonly allowedOrigins: ReadonlySet<string>;
}

const HOSTNAME = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const FORBIDDEN = [
  "VRM_TOKEN",
  "VRM_DEMO",
  "MCP_HTTP_AUTH_TOKEN",
  "MCP_HTTP_CREDENTIAL_MODE",
  "VRM_WRITE",
  "VRM_WRITE_SITES"
] as const;

/** Keeps only string bindings (Workers env also holds KV namespaces, secrets objects and so on). */
export function stringBindings(env: Readonly<Record<string, unknown>>): Env {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) if (typeof value === "string") out[key] = value;
  return out;
}

/** A bare serialised https origin: scheme and host only, no path, no trailing slash. */
function isHttpsOrigin(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === value.toLowerCase();
  } catch {
    return false;
  }
}

export function parseWorkerConfig(bindings: Readonly<Record<string, unknown>>): WorkerConfig {
  const env = stringBindings(bindings);
  const errors: string[] = [];
  const present = FORBIDDEN.filter((name) => (env[name] ?? "").trim() !== "");
  if (present.length > 0) {
    errors.push(
      `${present.join(", ")} must not be set on the hosted Worker (callers send their own VRM token, and it never writes)`
    );
  }
  const hostname = (env.MCP_PUBLIC_HOSTNAME ?? "").trim().toLowerCase();
  if (!HOSTNAME.test(hostname)) errors.push("MCP_PUBLIC_HOSTNAME must be a DNS hostname without scheme or port");
  const origins = (env.MCP_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
  const bad = origins.filter((origin) => !isHttpsOrigin(origin));
  if (bad.length > 0) errors.push(`MCP_ALLOWED_ORIGINS has invalid https origin(s) ${bad.join(",")}`);
  if (errors.length > 0) throw new ConfigError(`Invalid configuration: ${errors.join("; ")}`);
  const { config } = parseConfig(env);
  return {
    config,
    hostname,
    allowedOrigins: new Set([`https://${hostname}`, ...origins.map((origin) => origin.toLowerCase())])
  };
}
