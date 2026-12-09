import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import { ManualClock } from "../../../test/support/clock.js";
import { newClient } from "../../../test/support/clients.js";
import { FAKE_BASE_URLS, FakeVrm } from "../../../test/support/fake-vrm.js";
import { loadFixture } from "../../../test/support/fixtures.js";
import { parseConfig } from "../../config.js";
import { createLogger } from "../../log.js";
import { createVrmRuntime } from "../../vrm/http.js";
import { credentialAuthInfo } from "./credentials.js";
import { createHttpServerFactory, scopedLogger } from "./factory.js";
import type { Era } from "../../../test/support/clients.js";
import type { Env } from "../../config.js";
import type { VrmCredential } from "./credentials.js";
import type { Client } from "@modelcontextprotocol/client";
import { structuredOf } from "../../../test/support/tool-error.js";

const ME = loadFixture("users", "me");
const OPERATOR_TOKEN = "operator-token-0123456789";
const ALICE: VrmCredential = { token: "alice-token-0123456789abcdef", kind: "Token" };
const BOB: VrmCredential = { token: "bob-token-0123456789abcdef", kind: "Token" };

function setup(env: Env = { VRM_TOKEN: OPERATOR_TOKEN }) {
  const fake = new FakeVrm();
  for (const token of [OPERATOR_TOKEN, ALICE.token, BOB.token]) fake.secrets.add(token);
  const logs: string[] = [];
  const runtime = createVrmRuntime();
  const clock = new ManualClock();
  const logger = createLogger({ level: "debug", sink: (line) => logs.push(line) });
  const factory = createHttpServerFactory({
    config: parseConfig(env).config,
    logger,
    runtime,
    testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS, clock, random: () => 0 },
    now: () => clock.now()
  });
  // VRM answers with the caller's own account, so a cross-tenant leak would be visible.
  fake.on("GET", "/users/me", (request) => {
    const header = request.headers.get("x-authorization") ?? "";
    const name = header.includes(ALICE.token) ? "Alice" : header.includes(BOB.token) ? "Bob" : "Operator";
    const body = ME.body as { user: Record<string, unknown> };
    return { json: { ...body, user: { ...body.user, name } } };
  });
  return { fake, logs, logger, runtime, factory };
}

async function connect(factory: ReturnType<typeof setup>["factory"], era: Era, credential?: VrmCredential) {
  const handler = createMcpHandler(factory, { legacy: "stateless" });
  const options = credential === undefined ? {} : { authInfo: credentialAuthInfo(credential) };
  const client = newClient(era);
  await client.connect(
    new StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp"), {
      fetch: (url, init) => handler.fetch(new Request(url, init), options)
    })
  );
  return {
    client,
    close: async () => {
      await client.close();
      await handler.close();
    }
  };
}

const whoAmI = async (client: Client) => {
  const result = await client.callTool({ name: "vrm_get_user_me", arguments: {} });
  expect(result.isError).toBeUndefined();
  return (structuredOf(result) as { data: { name: string } }).data.name;
};

describe("createHttpServerFactory", () => {
  it.each(["modern", "legacy"] as const)(
    "serves %s clients with the operator token when no credential is attached",
    async (era) => {
      const { factory, fake } = setup();
      const { client, close } = await connect(factory, era);
      expect(await whoAmI(client)).toBe("Operator");
      expect(fake.requests[0]?.headers.get("x-authorization")).toBe(`Token ${OPERATOR_TOKEN}`);
      await close();
    }
  );

  it.each(["modern", "legacy"] as const)(
    "uses only the per-request credential for %s clients, never the operator token",
    async (era) => {
      const { factory, fake } = setup();
      const { client, close } = await connect(factory, era, ALICE);
      const result = await client.callTool({ name: "vrm_get_user_me", arguments: {} });
      expect((structuredOf(result) as { data: { name: string } }).data.name).toBe("Alice");
      expect(fake.requests.map((r) => r.headers.get("x-authorization"))).toEqual([`Token ${ALICE.token}`]);
      fake.assertNoTokenLeak(result);
      await close();
    }
  );

  it("uses the per-request credential instead of demo mode, without a demo login", async () => {
    const { factory, fake } = setup({ VRM_DEMO: "1" });
    const { client, close } = await connect(factory, "modern", ALICE);
    expect(await whoAmI(client)).toBe("Alice");
    expect(fake.requests.map((r) => [r.path, r.headers.get("x-authorization")])).toEqual([
      ["/users/me", `Token ${ALICE.token}`]
    ]);
    await close();
  });

  it("forwards a JWT credential with the Bearer kind", async () => {
    const { factory, fake } = setup({});
    const jwt: VrmCredential = { token: "aaaa.bbbb.cccc", kind: "Bearer" };
    const { client, close } = await connect(factory, "modern", jwt);
    await client.callTool({ name: "vrm_get_user_me", arguments: {} });
    expect(fake.requests[0]?.headers.get("x-authorization")).toBe("Bearer aaaa.bbbb.cccc");
    await close();
  });

  it("isolates cache and rate limiter per token", async () => {
    const { factory, fake, runtime } = setup({});
    const alice = await connect(factory, "modern", ALICE);
    const bob = await connect(factory, "modern", BOB);
    expect(await whoAmI(alice.client)).toBe("Alice");
    expect(await whoAmI(bob.client)).toBe("Bob");
    expect(await whoAmI(alice.client)).toBe("Alice"); // served from Alice's cache entry
    expect(await whoAmI(bob.client)).toBe("Bob");
    expect(fake.requests).toHaveLength(2);
    expect(runtime.limiters.size).toBe(2);
    await alice.close();
    await bob.close();
  });

  it("keeps per-request tokens out of every log line and off the shared logger", async () => {
    const { factory, logs, logger } = setup({ LOG_LEVEL: "debug" });
    const { client, close } = await connect(factory, "modern", ALICE);
    await whoAmI(client);
    await client.callTool({ name: "vrm_get_system_overview", arguments: { idSite: 1 } }).catch(() => undefined);
    await close();
    expect(logs.join("\n")).not.toContain(ALICE.token);
    // The shared (operator) logger never learned Alice's token: its secret list does not grow per caller.
    logger.info("probe", { note: ALICE.token });
    expect(JSON.parse(logs.at(-1) ?? "{}")).toMatchObject({ msg: "probe", note: ALICE.token });
  });

  it("creates its own runtime when none is given", async () => {
    const fake = new FakeVrm().on("GET", "/users/me", { json: ME.body });
    const factory = createHttpServerFactory({
      config: parseConfig({}).config,
      logger: createLogger({ level: "silent" }),
      testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS }
    });
    const { client, close } = await connect(factory, "modern", ALICE);
    expect((await client.callTool({ name: "vrm_get_user_me", arguments: {} })).isError).toBeUndefined();
    expect(fake.requests.map((r) => r.headers.get("x-authorization"))).toEqual([`Token ${ALICE.token}`]);
    await close();
  });
});

describe("scopedLogger", () => {
  it("redacts its own secrets before delegating and keeps them off the base logger", () => {
    const lines: string[] = [];
    const base = createLogger({ level: "debug", sink: (line) => lines.push(line) });
    const scoped = scopedLogger(base, ["first-secret-value"]);
    scoped.addSecret("second-secret-value");
    scoped.addSecret("second-secret-value");
    scoped.debug("d first-secret-value", { note: "second-secret-value" });
    scoped.info("i", { nested: { deep: "first-secret-value" } });
    scoped.warn("w second-secret-value");
    scoped.error("e", { list: ["first-secret-value"] });
    base.info("base first-secret-value");
    expect(lines).toHaveLength(5);
    expect(lines.slice(0, 4).join("\n")).not.toMatch(/first-secret-value|second-secret-value/);
    expect(lines.map((line) => (JSON.parse(line) as { level: string }).level)).toEqual([
      "debug",
      "info",
      "warn",
      "error",
      "info"
    ]);
    expect(lines[0]).toContain("[REDACTED]");
    // The base logger never learned the scoped secrets.
    expect(lines[4]).toContain("first-secret-value");
  });

  it("forgets a removed secret without touching the base logger", () => {
    const lines: string[] = [];
    const base = createLogger({ level: "debug", sink: (line) => lines.push(line) });
    const scoped = scopedLogger(base, ["kept-secret-value", "dropped-secret-value"]);
    scoped.addSecret("dropped-secret-value");
    scoped.removeSecret("never-registered");
    scoped.removeSecret("dropped-secret-value");
    scoped.info("kept-secret-value dropped-secret-value");
    expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ msg: "[REDACTED] dropped-secret-value" });
  });
});
