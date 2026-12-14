/** Builds the real server factory wired to the fake VRM, for in-process tests. */
import { parseConfig } from "../../src/config.js";
import { createLogger } from "../../src/log.js";
import { createServerFactory } from "../../src/server.js";
import { createVrmRuntime } from "../../src/vrm/http.js";
import { ManualClock } from "./clock.js";
import { FAKE_BASE_URLS, FakeVrm } from "./fake-vrm.js";
import type { Env } from "../../src/config.js";
import type { McpServer } from "@modelcontextprotocol/server";

export const TEST_TOKEN = "test-token-0123456789abcdef";

export interface TestServer {
  readonly factory: () => McpServer;
  readonly fake: FakeVrm;
  readonly clock: ManualClock;
  readonly logs: string[];
}

/** Extra server deps for write-tier tests (ADR-012). */
export interface TestServerOptions {
  readonly approvalTimeoutMs?: number;
  readonly auditSink?: (line: string) => void;
}

export function testServer(
  env: Env = { VRM_TOKEN: TEST_TOKEN },
  fake = new FakeVrm(),
  options: TestServerOptions = {}
): TestServer {
  const { config } = parseConfig(env);
  if (config.token !== undefined) fake.secrets.add(config.token);
  const clock = new ManualClock();
  const logs: string[] = [];
  const logger = createLogger({ level: "debug", sink: (line) => logs.push(line) });
  const factory = createServerFactory({
    config,
    logger,
    runtime: createVrmRuntime(),
    testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS, clock, random: () => 0 },
    now: () => clock.now(),
    ...options
  });
  return { factory, fake, clock, logs };
}
