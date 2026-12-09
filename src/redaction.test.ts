/**
 * Regression tests for the token leak found by test/error-matrix.test.ts (B2-I audit).
 *
 * Before the fix, an error body that quoted the access token (a verbose upstream page, a proxy
 * that echoes request headers) was copied into `error.why` and reached the model. Three layers now
 * stop it, and each is pinned here on its own:
 * 1. the VRM core redacts its credentials from VRM's wording before truncating it (src/vrm/http.ts);
 * 2. the logger exposes exact-match redaction of every registered secret (src/log.ts), and the
 *    per-client HTTP logger chains its own secrets to the base logger's (src/transports/http/factory.ts);
 * 3. the registry runs every tool result, error or success, through it (src/registry.ts).
 */
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { ManualClock } from "../test/support/clock.js";
import { FAKE_BASE_URLS, FakeVrm } from "../test/support/fake-vrm.js";
import { REDACTED, createLogger, replaceSecrets } from "./log.js";
import { createToolHost, defineTool, finalizeTools, redactResult, registerVrmTool } from "./registry.js";
import { scopedLogger } from "./transports/http/factory.js";
import { VrmError } from "./vrm/errors.js";
import { VrmHttp, createVrmRuntime } from "./vrm/http.js";
import type { VrmClient } from "./vrm/http.js";

const TOKEN = "tok-secret-1234567890abcdef";

describe("replaceSecrets", () => {
  it("replaces every occurrence of every secret and leaves other text alone", () => {
    expect(replaceSecrets("a SECRET1 b SECRET1 c SECRET2", ["SECRET1", "SECRET2"])).toBe(
      `a ${REDACTED} b ${REDACTED} c ${REDACTED}`
    );
    expect(replaceSecrets("nothing here", ["SECRET1"])).toBe("nothing here");
  });

  it("ignores an empty secret instead of redacting between every character", () => {
    expect(replaceSecrets("abc", [""])).toBe("abc");
  });
});

describe("Logger.redactSecrets", () => {
  it("redacts registered secrets by exact match only, unlike log lines", () => {
    const logger = createLogger({ level: "silent", secrets: [TOKEN] });
    expect(logger.redactSecrets(`x ${TOKEN} y`)).toBe(`x ${REDACTED} y`);
    // Log lines also blank anything shaped like a credential; tool output must not lose such text.
    expect(logger.redactSecrets("Token HomeAssistant01 for the dashboard")).toBe(
      "Token HomeAssistant01 for the dashboard"
    );
  });

  it("redacts secrets added later, and skips ones too short to be a credential", () => {
    const logger = createLogger({ level: "silent" });
    logger.addSecret("later-secret-value");
    logger.addSecret("abc");
    expect(logger.redactSecrets("later-secret-value abc")).toBe(`${REDACTED} abc`);
  });

  it("a scoped HTTP logger redacts its own credential and the base logger's", () => {
    const base = createLogger({ level: "silent", secrets: ["operator-secret-1"] });
    const scoped = scopedLogger(base, ["client-secret-1"]);
    scoped.addSecret("client-secret-2");
    expect(scoped.redactSecrets("operator-secret-1 client-secret-1 client-secret-2")).toBe(
      `${REDACTED} ${REDACTED} ${REDACTED}`
    );
    // The client's credentials never become the base logger's secrets.
    expect(base.redactSecrets("client-secret-1")).toBe("client-secret-1");
  });
});

describe("VrmHttp error wording", () => {
  const setup = (auth: ConstructorParameters<typeof VrmHttp>[0]["auth"]) => {
    const fake = new FakeVrm();
    const http = new VrmHttp({
      auth,
      timeoutMs: 1000,
      cache: false,
      runtime: createVrmRuntime(),
      retry: { maxRetries: 0, baseMs: 1, capMs: 1, maxRetryAfterMs: 0 },
      testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS, clock: new ManualClock(), random: () => 0 }
    });
    return { fake, http };
  };

  it("redacts the configured token from VRM's message", async () => {
    const { fake, http } = setup({ kind: "token", token: TOKEN, tokenKind: "Token" });
    fake.on("GET", "/users/me", { status: 401, json: { success: false, errors: `bad token ${TOKEN}` } });
    const error = (await http.request({ route: "users.me" }).catch((caught: unknown) => caught)) as VrmError;
    expect(error).toBeInstanceOf(VrmError);
    expect(error.code).toBe("auth");
    expect(error.why).toBe(`bad token ${REDACTED}`);
  });

  it("redacts before the 300-character cut, so a split token cannot survive as a prefix", async () => {
    const { fake, http } = setup({ kind: "token", token: TOKEN, tokenKind: "Token" });
    const padding = "p".repeat(290);
    fake.on("GET", "/users/me", { status: 403, json: { success: false, errors: `${padding}${TOKEN}` } });
    const error = (await http.request({ route: "users.me" }).catch((caught: unknown) => caught)) as VrmError;
    expect(error.code).toBe("forbidden");
    expect(error.why).toBe(`${padding}${REDACTED}`);
    expect(error.why).not.toContain(TOKEN.slice(0, 6));
  });

  it("redacts the demo session token, which only exists after the demo login", async () => {
    const demoToken = "demo-session-jwt-0123456789";
    const { fake, http } = setup({ kind: "demo" });
    fake
      .withDemoLogin(demoToken)
      .on("GET", "/users/me", { status: 404, json: { success: false, errors: `no user for Bearer ${demoToken}` } });
    const error = (await http.request({ route: "users.me" }).catch((caught: unknown) => caught)) as VrmError;
    expect(error.code).toBe("not_found");
    expect(error.why).toBe(`no user for Bearer ${REDACTED}`);
  });

  it("redacts a network error message that quotes the token", async () => {
    const { fake, http } = setup({ kind: "token", token: TOKEN, tokenKind: "Token" });
    fake.on("GET", "/users/me", { networkError: `proxy refused X-Authorization: Token ${TOKEN}` });
    const error = (await http.request({ route: "users.me" }).catch((caught: unknown) => caught)) as VrmError;
    expect(error.code).toBe("network");
    expect(error.why).toBe(`request failed: proxy refused X-Authorization: Token ${REDACTED}`);
  });
});

describe("registry result redaction", () => {
  const logger = createLogger({ level: "silent", secrets: [TOKEN] });
  const unusedVrm: VrmClient = {
    demo: false,
    request: () => Promise.reject(new Error("unused")),
    getJson: () => Promise.reject(new Error("unused"))
  };

  async function call(handler: () => Promise<{ note: string }>) {
    const server = new McpServer({ name: "t", version: "0" });
    const host = createToolHost(server, {
      config: { maxOutputBytes: 100_000, exposePii: false, locationPrecision: "none" },
      vrm: unusedVrm,
      logger
    });
    registerVrmTool(
      host,
      defineTool({
        name: "vrm_echo_note",
        title: "Echo a note",
        toolset: "core",
        description: "Get a note back from a handler, for testing that results never carry a token (max 1 call).",
        input: z.strictObject({}),
        output: z.object({ note: z.string() }),
        handler
      })
    );
    finalizeTools(host, { toolsets: ["core"], tools: undefined, readOnly: true });
    const mcp = createMcpHandler(() => server, { legacy: "stateless" });
    const client = new Client({ name: "c", version: "0" }, { versionNegotiation: { mode: "legacy" } });
    await client.connect(
      new StreamableHTTPClientTransport(new URL("http://127.0.0.1/mcp"), {
        fetch: (url, init) => mcp.fetch(new Request(url, init))
      })
    );
    try {
      return await client.callTool({ name: "vrm_echo_note", arguments: {} });
    } finally {
      await client.close();
      await mcp.close();
    }
  }

  it("redacts a token that a handler's data carries, in text and structuredContent alike", async () => {
    const result = await call(() => Promise.resolve({ note: `echoed ${TOKEN}` }));
    expect(result.isError).toBeUndefined();
    expect((result.structuredContent as { data: { note: string } }).data.note).toBe(`echoed ${REDACTED}`);
    expect(JSON.parse((result.content[0] as { text: string }).text)).toEqual(result.structuredContent);
  });

  it("redacts a token that an endpoint put into an error's why", async () => {
    const result = await call(() =>
      Promise.reject(new VrmError("api_error", { why: `VRM said: ${TOKEN} is invalid`, httpStatus: 200 }))
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    expect(JSON.parse((result.content[1] as { text: string }).text)).toEqual({
      error: {
        code: "api_error",
        message: "VRM reported an error",
        why: `VRM said: ${REDACTED} is invalid`,
        httpStatus: 200,
        retryable: false,
        hint: "Read the VRM message; it usually names the missing or invalid parameter."
      }
    });
    expect((result.content[0] as { text: string }).text).toContain(`Why: VRM said: ${REDACTED} is invalid.`);
  });

  it("returns the same object shape untouched when there is nothing to redact", () => {
    const clean = {
      content: [
        { type: "text" as const, text: "plain" },
        { type: "image" as const, data: TOKEN, mimeType: "image/png" }
      ],
      structuredContent: { data: { note: "plain" } }
    };
    const out = redactResult(clean, logger);
    expect(out.structuredContent).toEqual(clean.structuredContent);
    // Non-text blocks are opaque bytes and pass through as they are.
    expect(out.content[1]).toBe(clean.content[1]);
    expect(out.content[0]).toEqual({ type: "text", text: "plain" });
  });

  it("redacts a secret containing a quote or backslash inside JSON text (regression: WS1 F5)", () => {
    // JSON.stringify escapes " and \, so a plain search of the serialised text misses the secret.
    const quoted = createLogger({ level: "silent" });
    const secret = 'abc"def\\ghi12';
    quoted.addSecret(secret);
    const structured = { data: { echo: `x ${secret} y`, [secret]: 1 } };
    const out = redactResult(
      { content: [{ type: "text", text: JSON.stringify(structured) }], structuredContent: structured },
      quoted
    );
    const expected = { data: { echo: `x ${REDACTED} y`, [REDACTED]: 1 } };
    expect(out.structuredContent).toEqual(expected);
    expect(JSON.parse((out.content[0] as { text: string }).text)).toEqual(expected);
    expect(JSON.stringify(out)).not.toContain("def");
    const error = redactResult(
      { isError: true, content: [{ type: "text", text: JSON.stringify({ error: { why: secret } }) }] },
      quoted
    );
    expect(error.structuredContent).toBeUndefined();
    expect((error.content[0] as { text: string }).text).toBe(JSON.stringify({ error: { why: REDACTED } }));
  });
});
