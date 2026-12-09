/**
 * The server factory behind the HTTP entries.
 *
 * Without a per-request credential it is exactly createServerFactory (the operator's VRM_TOKEN or
 * demo mode). With one (ADR-009 `per-request` mode, or the hosted Worker) it builds a server whose
 * VRM client uses that token only, sharing the process-wide runtime: the core keys limiters and
 * cache entries by a hash of the token, so two callers never see each other's data or budget.
 *
 * Two bounds keep a stream of distinct tokens from growing memory without limit:
 * - each per-request server gets its own scoped logger, so the token is registered as a secret on
 *   that logger only (the shared logger's secret list does not grow per caller);
 * - the core keeps its per-credential limiter and breaker tables bounded (least recently used
 *   first, never dropping a blocked limiter or an open breaker; see src/vrm/lru.ts).
 *
 * Runtime-agnostic: used by the Node entry and the Worker.
 */
import { redact, replaceSecrets } from "../../log.js";
import { buildServer, createServerFactory, createVrmClient } from "../../server.js";
import { createVrmRuntime } from "../../vrm/http.js";
import { credentialFromContext } from "./credentials.js";
import type { LogFields, Logger } from "../../log.js";
import type { ServerDeps } from "../../server.js";
import type { McpRequestContext, McpServer } from "@modelcontextprotocol/server";

/** A factory the HTTP entries call once per request. Zero-argument factories are assignable. */
export type HttpServerFactory = (ctx?: Partial<McpRequestContext>) => McpServer;

/** A logger that redacts its own secrets, then delegates. Its secrets never reach `base`. */
export function scopedLogger(base: Logger, secrets: readonly string[]): Logger {
  const own = [...secrets];
  const scrub = (msg: string, fields: LogFields | undefined): [string, LogFields | undefined] => [
    redact(msg, own) as string,
    redact(fields, own) as LogFields | undefined
  ];
  return {
    debug: (msg, fields) => {
      base.debug(...scrub(msg, fields));
    },
    info: (msg, fields) => {
      base.info(...scrub(msg, fields));
    },
    warn: (msg, fields) => {
      base.warn(...scrub(msg, fields));
    },
    error: (msg, fields) => {
      base.error(...scrub(msg, fields));
    },
    addSecret: (secret) => {
      if (!own.includes(secret)) own.push(secret);
    },
    removeSecret: (secret) => {
      const index = own.indexOf(secret);
      if (index !== -1) own.splice(index, 1);
    },
    redactSecrets: (text) => base.redactSecrets(replaceSecrets(text, own))
  };
}

export function createHttpServerFactory(deps: ServerDeps): HttpServerFactory {
  const runtime = deps.runtime ?? createVrmRuntime();
  const operator = createServerFactory({ ...deps, runtime });
  return (ctx) => {
    const credential = credentialFromContext(ctx);
    if (credential === undefined) return operator();
    const config = { ...deps.config, demo: false, token: credential.token, tokenKind: credential.kind };
    const scoped: ServerDeps = { ...deps, config, runtime, logger: scopedLogger(deps.logger, [credential.token]) };
    return buildServer(scoped, createVrmClient(scoped, runtime));
  };
}
