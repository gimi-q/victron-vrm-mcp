/**
 * stdio transport. serveStdio serves both protocol eras from one factory: 2026-07-28
 * (server/discover + per-request _meta) and the 2025 initialize handshake. stdout carries only
 * JSON-RPC; all logging goes to stderr.
 */
import { StdioServerTransport, serveStdio } from "@modelcontextprotocol/server/stdio";
import type { Readable, Writable } from "node:stream";
import type { McpServer } from "@modelcontextprotocol/server";

export interface StdioOptions {
  /** Defaults to process.stdin / process.stdout. Tests pass in-memory streams. */
  readonly input?: Readable;
  readonly output?: Writable;
  readonly onerror?: (error: Error) => void;
}

export interface StdioHandle {
  close(): Promise<void>;
}

/** What serveStdio does without a callback: a transport error is dropped. */
const ignoreError = (): void => undefined;

/**
 * Each stream not given falls back to the process's own (StdioServerTransport's defaults), so a
 * caller can replace one side only.
 */
export function startStdio(
  factory: () => McpServer,
  { input, output, onerror = ignoreError }: StdioOptions = {}
): StdioHandle {
  return serveStdio(factory, { transport: new StdioServerTransport(input, output), onerror });
}
