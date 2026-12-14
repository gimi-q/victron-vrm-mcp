/** Every registered tool and the tools/list a fully enabled server returns. */
import { registerAllDomains } from "../../src/tools/index.js";
import { connectHttp } from "./clients.js";
import { registrationHost } from "./host.js";
import { testServer } from "./server.js";
import type { AnyVrmToolDef } from "../../src/registry.js";
import type { Tool } from "@modelcontextprotocol/client";

export const ALL_TOOLSETS_ENV = {
  VRM_TOKEN: "x-token-0123456789",
  VRM_TOOLSETS: "all,widgets,location,admin-readonly"
};

/** Every toolset plus the write tier (ADR-012) for the matrix site: tools/list shows every tool. */
export const WRITE_SITE = 151_734;
export const ALL_WITH_WRITES_ENV = { ...ALL_TOOLSETS_ENV, VRM_WRITE: "1", VRM_WRITE_SITES: String(WRITE_SITE) };

export function allDefinitions(): AnyVrmToolDef[] {
  const host = registrationHost();
  registerAllDomains(host);
  return host.queued;
}

/** The read-only tools: everything a server lists while VRM_WRITE is off. */
export function readDefinitions(): AnyVrmToolDef[] {
  return allDefinitions().filter((def) => def.toolset !== "write");
}

export async function listTools(env: Record<string, string> = ALL_TOOLSETS_ENV): Promise<Tool[]> {
  const { client, close } = await connectHttp(testServer(env).factory, "legacy");
  try {
    return (await client.listTools()).tools;
  } finally {
    await close();
  }
}
