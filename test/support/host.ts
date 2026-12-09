/** A ToolHost over a throwaway McpServer, for tests that only inspect registrations. */
import { McpServer } from "@modelcontextprotocol/server";
import { createLogger } from "../../src/log.js";
import { createToolHost } from "../../src/registry.js";
import type { ToolHost } from "../../src/registry.js";
import type { VrmClient } from "../../src/vrm/http.js";

const unusedVrm: VrmClient = {
  demo: false,
  request: () => Promise.reject(new Error("not used in registration tests")),
  getJson: () => Promise.reject(new Error("not used in registration tests"))
};

export function registrationHost(): ToolHost {
  return createToolHost(new McpServer({ name: "t", version: "0" }), {
    config: { maxOutputBytes: 100_000, exposePii: false, locationPrecision: "none" },
    vrm: unusedVrm,
    logger: createLogger({ level: "silent" })
  });
}
