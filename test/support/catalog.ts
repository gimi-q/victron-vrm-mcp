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

export function allDefinitions(): AnyVrmToolDef[] {
  const host = registrationHost();
  registerAllDomains(host);
  return host.queued;
}

export async function listTools(env: Record<string, string> = ALL_TOOLSETS_ENV): Promise<Tool[]> {
  const { client, close } = await connectHttp(testServer(env).factory, "legacy");
  try {
    return (await client.listTools()).tools;
  } finally {
    await close();
  }
}
