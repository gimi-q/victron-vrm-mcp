/**
 * Dual-era MCP clients for in-process tests. Every helper takes the same server factory the
 * product uses, so tests exercise exactly what ships.
 *
 * - "modern": pins protocol 2026-07-28 (server/discover + per-request _meta).
 * - "legacy": the 2025-11-25 initialize handshake (what Cursor and older SDK clients speak).
 * - "legacy-2025-06-18": a legacy client that only offers 2025-06-18.
 *
 * Transports:
 * - http: createMcpHandler(factory) driven through handler.fetch (no socket), as the SDK's
 *   testing guide recommends.
 * - stdio: the real serveStdio entry over in-memory streams.
 */
import { PassThrough } from "node:stream";
import { Client, ReadBuffer, StreamableHTTPClientTransport, serializeMessage } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { startStdio } from "../../src/transports/stdio.js";
import type { JSONRPCMessage, McpServer } from "@modelcontextprotocol/server";
import type { Transport } from "@modelcontextprotocol/client";

export const ERAS = ["modern", "legacy", "legacy-2025-06-18"] as const;
export type Era = (typeof ERAS)[number];
export const TRANSPORTS = ["http", "stdio"] as const;
export type TestTransport = (typeof TRANSPORTS)[number];

export const EXPECTED_PROTOCOL: Readonly<Record<Era, string>> = {
  modern: "2026-07-28",
  legacy: "2025-11-25",
  "legacy-2025-06-18": "2025-06-18"
};

export function newClient(era: Era): Client {
  const info = { name: `vrm-test-${era}`, version: "0.0.0" };
  if (era === "modern") return new Client(info, { versionNegotiation: { mode: { pin: "2026-07-28" } } });
  if (era === "legacy") return new Client(info, { versionNegotiation: { mode: "legacy" } });
  return new Client(info, { supportedProtocolVersions: ["2025-06-18"] });
}

export interface Connected {
  readonly client: Client;
  close(): Promise<void>;
}

/** Runs on the client before it connects: register capabilities and request handlers here. */
export type ClientSetup = (client: Client) => void;

export async function connectHttp(factory: () => McpServer, era: Era, setup?: ClientSetup): Promise<Connected> {
  const handler = createMcpHandler(factory, { legacy: "stateless" });
  const transport = new StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp"), {
    fetch: (url, init) => handler.fetch(new Request(url, init))
  });
  const client = newClient(era);
  setup?.(client);
  await client.connect(transport);
  return {
    client,
    close: async () => {
      await client.close();
      await handler.close();
    }
  };
}

/** Client side of an in-memory stdio pipe. */
class StreamClientTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private readonly buffer = new ReadBuffer();

  constructor(
    private readonly input: PassThrough,
    private readonly output: PassThrough
  ) {}

  start(): Promise<void> {
    this.input.on("data", (chunk: Buffer) => {
      this.buffer.append(chunk);
      for (let message = this.buffer.readMessage(); message !== null; message = this.buffer.readMessage()) {
        this.onmessage?.(message);
      }
    });
    return Promise.resolve();
  }

  send(message: JSONRPCMessage): Promise<void> {
    this.output.write(serializeMessage(message));
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.output.end();
    this.onclose?.();
    return Promise.resolve();
  }
}

export async function connectStdio(factory: () => McpServer, era: Era, setup?: ClientSetup): Promise<Connected> {
  const toServer = new PassThrough();
  const toClient = new PassThrough();
  const handle = startStdio(factory, { input: toServer, output: toClient });
  const client = newClient(era);
  setup?.(client);
  await client.connect(new StreamClientTransport(toClient, toServer));
  return {
    client,
    close: async () => {
      await client.close();
      await handle.close();
    }
  };
}

export function connect(
  factory: () => McpServer,
  era: Era,
  transport: TestTransport,
  setup?: ClientSetup
): Promise<Connected> {
  return transport === "http" ? connectHttp(factory, era, setup) : connectStdio(factory, era, setup);
}
