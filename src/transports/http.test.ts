import { connect as netConnect } from "node:net";
import { fc, test as fcTest } from "@fast-check/vitest";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newClient } from "../../test/support/clients.js";
import { FAKE_BASE_URLS, FakeVrm } from "../../test/support/fake-vrm.js";
import { loadFixture } from "../../test/support/fixtures.js";
import { TEST_TOKEN, testServer } from "../../test/support/server.js";
import { parseConfig } from "../config.js";
import { VERSION } from "../version.js";
import { createLogger } from "../log.js";
import { createVrmRuntime } from "../vrm/http.js";
import { createHttpServerFactory } from "./http/factory.js";
import { allowedHostSet, constantTimeEqual, createGuardedHandler, httpSettings, startHttp } from "./http.js";
import type { HttpConfig } from "../config.js";
import type { Era } from "../../test/support/clients.js";
import type { HttpHandle, HttpServerFactory } from "./http.js";
import type { McpServer } from "@modelcontextprotocol/server";

const PORT = 3000;
const AUTH = "t".repeat(40);
const VRM_USER_TOKEN = "caller-vrm-token-0123456789abcdef";
const LOOPBACK: HttpConfig = { host: "127.0.0.1", port: PORT, allowedHosts: [], authToken: undefined };
const ME = loadFixture("users", "me");

const initialize = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } }
});

function post(path: string, headers: Record<string, string> = {}, body: string = initialize): Request {
  return new Request(`http://127.0.0.1:${PORT}${path}`, {
    method: "POST",
    headers: {
      host: `127.0.0.1:${PORT}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...headers
    },
    body
  });
}

/** A client-side fetch into a guarded handler, with the Host header a socket client would send. */
function viaGuard(guarded: { fetch(request: Request): Promise<Response> }): typeof fetch {
  return (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("host", `127.0.0.1:${PORT}`);
    return guarded.fetch(new Request(url, { ...init, headers }));
  };
}

/** A factory that counts how often the MCP handler built a server (handler reach). */
function countingFactory(env = { VRM_TOKEN: TEST_TOKEN }) {
  const server = testServer(env);
  let calls = 0;
  const factory: HttpServerFactory = () => {
    calls++;
    return server.factory();
  };
  return { ...server, factory, calls: () => calls };
}

/** Sends raw bytes over a socket, so request targets reach the server exactly as written. */
function raw(port: number, request: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const socket = netConnect(port, "127.0.0.1");
    let text = "";
    socket.setEncoding("latin1");
    socket.on("data", (chunk: string) => (text += chunk));
    socket.on("error", reject);
    socket.on("close", () => {
      resolve({ status: Number(/^HTTP\/1\.1 (\d{3})/.exec(text)?.[1] ?? 0), text });
    });
    socket.end(request);
  });
}

const rawPost = (port: number, target: string, extra = "", body = initialize) =>
  raw(
    port,
    `POST ${target} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\n` +
      `Accept: application/json, text/event-stream\r\nContent-Length: ${Buffer.byteLength(body)}\r\n` +
      `Connection: close\r\n${extra}\r\n${body}`
  );

describe("createGuardedHandler", () => {
  const handler = (config: Partial<HttpConfig> = {}) => {
    const counting = countingFactory();
    return { ...counting, guarded: createGuardedHandler(counting.factory, { ...LOOPBACK, ...config }, PORT) };
  };

  it("serves MCP on exactly /mcp", async () => {
    const { guarded, calls } = handler();
    const response = await guarded.fetch(post("/mcp"));
    expect(response.status).toBe(200);
    expect(calls()).toBe(1);
    await guarded.close();
  });

  it.each(["/", "/mcpx", "/mcp/", "/mcp/../x", "/MCP", "/mcp/sub", "/api/mcp", "/%6Dcp", "/mcp%2F"])(
    "answers 404 for %s without reaching the MCP handler",
    async (path) => {
      const { guarded, calls } = handler();
      const response = await guarded.fetch(post(path));
      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toBe("application/problem+json");
      expect(calls()).toBe(0);
    }
  );

  it.each(["evil.example", "127.0.0.1:9999", "", "localhost.evil.example:3000", "127.0.0.1"])(
    "rejects Host %j (DNS rebinding)",
    async (host) => {
      const { guarded, calls } = handler();
      const response = await guarded.fetch(post("/mcp", { host }));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ status: 403, title: "Host not allowed" });
      expect(calls()).toBe(0);
    }
  );

  it.each(["localhost:3000", "LOCALHOST:3000", "[::1]:3000", "127.0.0.1:3000"])(
    "accepts loopback Host %s",
    async (host) => {
      expect((await handler().guarded.fetch(post("/mcp", { host }))).status).toBe(200);
    }
  );

  it("accepts hosts and origins from MCP_HTTP_ALLOWED_HOSTS", async () => {
    const { guarded } = handler({ allowedHosts: ["mcp.example.com"] });
    expect(
      (await guarded.fetch(post("/mcp", { host: "mcp.example.com", origin: "https://mcp.example.com" }))).status
    ).toBe(200);
  });

  it.each(["https://evil.example", "null", "file:///etc", "not a url", "http://localhost.evil.example"])(
    "rejects Origin %j",
    async (origin) => {
      const response = await handler().guarded.fetch(post("/mcp", { origin }));
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ status: 403, title: "Origin not allowed" });
    }
  );

  it("accepts loopback origins and requests without an Origin", async () => {
    const { guarded } = handler();
    expect((await guarded.fetch(post("/mcp", { origin: "http://localhost:5173" }))).status).toBe(200);
    expect((await guarded.fetch(post("/mcp"))).status).toBe(200);
  });

  it("requires the bearer token when one is configured", async () => {
    const { guarded, calls } = handler({ authToken: AUTH });
    for (const authorization of [
      undefined,
      "Bearer wrong",
      `Bearer ${AUTH}x`,
      AUTH,
      `bearer ${AUTH}`,
      `Bearer  ${AUTH}`
    ]) {
      const response = await guarded.fetch(post("/mcp", authorization === undefined ? {} : { authorization }));
      expect(response.status, String(authorization)).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe('Bearer realm="vrm-mcp"');
      expect(await response.json()).toEqual({ status: 401, title: "Unauthorized" });
    }
    expect(calls()).toBe(0);
    expect((await guarded.fetch(post("/mcp", { authorization: `Bearer ${AUTH}` }))).status).toBe(200);
  });

  it("answers 405 for GET and DELETE on /mcp (stateless: no SSE stream, no session)", async () => {
    const { guarded } = handler();
    for (const method of ["GET", "DELETE", "OPTIONS"]) {
      const response = await guarded.fetch(
        new Request(`http://127.0.0.1:${PORT}/mcp`, { method, headers: { host: `127.0.0.1:${PORT}` } })
      );
      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
    }
  });

  it("refuses credentials in the query string", async () => {
    const response = await handler().guarded.fetch(post(`/mcp?token=${VRM_USER_TOKEN}`));
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(VRM_USER_TOKEN);
  });

  it("enforces the body limit from Content-Length and from the streamed body", async () => {
    const { guarded, calls } = handler({ maxBodyBytes: 1024 });
    const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(2000) } });
    expect((await guarded.fetch(post("/mcp", {}, big))).status).toBe(413);
    const streamed = new Request(`http://127.0.0.1:${PORT}/mcp`, {
      method: "POST",
      headers: {
        host: `127.0.0.1:${PORT}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream"
      },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(big));
          controller.close();
        }
      }),
      duplex: "half"
    });
    expect((await guarded.fetch(streamed)).status).toBe(413);
    expect(calls()).toBe(0);
  });

  it("puts requests without client info in one shared local bucket", async () => {
    const { guarded } = handler({ rateLimitPerMinute: 1 });
    expect((await guarded.fetch(post("/mcp"))).status).toBe(200);
    expect((await guarded.fetch(post("/mcp"), { client: "local" })).status).toBe(429);
    expect((await guarded.fetch(post("/mcp"), { client: "" })).status).toBe(200);
  });

  it("logs SDK-level rejections as warnings with the error", async () => {
    const lines: string[] = [];
    const counting = countingFactory();
    const guarded = createGuardedHandler(counting.factory, LOOPBACK, PORT, {
      logger: createLogger({ level: "debug", sink: (line) => lines.push(line) })
    });
    expect((await guarded.fetch(post("/mcp", { "content-type": "text/plain" }))).status).toBe(415);
    const warning = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((r) => r.msg === "mcp handler error");
    expect(warning).toMatchObject({
      level: "warn",
      error: { message: "Unsupported Media Type: Content-Type must be application/json" }
    });
  });

  it("rate limits each client", async () => {
    const { guarded } = handler({ rateLimitPerMinute: 2 });
    expect((await guarded.fetch(post("/mcp"), { client: "a" })).status).toBe(200);
    expect((await guarded.fetch(post("/mcp"), { client: "a" })).status).toBe(200);
    const limited = await guarded.fetch(post("/mcp"), { client: "a" });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("30");
    expect((await guarded.fetch(post("/mcp"), { client: "b" })).status).toBe(200);
    expect((await guarded.fetch(post("/mcp"))).status).toBe(200);
  });

  it("serves /healthz and /readyz, and reports draining after drain()", async () => {
    const { guarded } = handler();
    const get = (path: string) =>
      guarded.fetch(new Request(`http://10.0.0.5:${PORT}${path}`, { headers: { host: `10.0.0.5:${PORT}` } }));
    expect(await (await get("/healthz")).json()).toEqual({ status: "ok" });
    expect((await get("/readyz")).status).toBe(200);
    guarded.drain();
    expect((await get("/readyz")).status).toBe(503);
    expect((await get("/healthz")).status).toBe(200);
    const refused = await guarded.fetch(post("/mcp"));
    expect(refused.status).toBe(503);
    expect(refused.headers.get("connection")).toBe("close");
  });

  it("passes MCP protocol header errors through from the SDK as 4xx, never 5xx", async () => {
    const { guarded } = handler();
    const response = await guarded.fetch(
      post(
        "/mcp",
        { "mcp-protocol-version": "1999-01-01" },
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
      )
    );
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.status).toBeLessThan(500);
    const unsupportedType = await guarded.fetch(post("/mcp", { "content-type": "text/plain" }));
    expect(unsupportedType.status).toBe(415);
  });

  describe("per-request credentials (ADR-009)", () => {
    function perRequest(config: Partial<HttpConfig> = {}) {
      const fake = new FakeVrm().on("GET", "/users/me", { json: ME.body });
      fake.secrets.add(VRM_USER_TOKEN);
      fake.secrets.add(AUTH);
      const lines: string[] = [];
      const factory = createHttpServerFactory({
        config: parseConfig({ VRM_TOKEN: TEST_TOKEN }).config,
        logger: createLogger({ level: "debug", sink: (line) => lines.push(line) }),
        runtime: createVrmRuntime(),
        testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS, random: () => 0 }
      });
      const guarded = createGuardedHandler(factory, { ...LOOPBACK, credentialMode: "per-request", ...config }, PORT);
      return { fake, guarded, lines };
    }

    async function client(
      guarded: ReturnType<typeof perRequest>["guarded"],
      era: Era,
      headers: Record<string, string>
    ) {
      const c = newClient(era);
      await c.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), {
          fetch: viaGuard(guarded),
          requestInit: { headers }
        })
      );
      return c;
    }

    it.each(["modern", "legacy"] as const)("calls VRM with the caller's X-VRM-Token for %s clients", async (era) => {
      const { fake, guarded, lines } = perRequest({ authToken: AUTH });
      const c = await client(guarded, era, { "x-vrm-token": VRM_USER_TOKEN, authorization: `Bearer ${AUTH}` });
      const result = await c.callTool({ name: "vrm_get_user_me", arguments: {} });
      expect(result.isError).toBeUndefined();
      const sent = fake.requests.map((request) => request.headers.get("x-authorization"));
      expect(sent).toEqual([`Token ${VRM_USER_TOKEN}`]);
      // The MCP_HTTP_AUTH_TOKEN bearer never travels to VRM, and the operator token is not used.
      expect(JSON.stringify(fake.requests.map((r) => [...r.headers]))).not.toContain(AUTH);
      expect(JSON.stringify(sent)).not.toContain(TEST_TOKEN);
      fake.assertNoTokenLeak(result);
      expect(lines.join("\n")).not.toContain(VRM_USER_TOKEN);
      await c.close();
    });

    it("refuses requests without a well-formed X-VRM-Token", async () => {
      const { guarded } = perRequest();
      for (const headers of [{}, { "x-vrm-token": "short" }, { "x-vrm-token": `Token ${VRM_USER_TOKEN}` }]) {
        const response = await guarded.fetch(post("/mcp", headers));
        expect(response.status).toBe(401);
        expect(response.headers.get("www-authenticate")).toBe('Token realm="vrm-mcp"');
        expect(await response.json()).toEqual({ status: 401, title: "Missing or malformed X-VRM-Token" });
      }
    });

    it("checks the server bearer before the VRM token", async () => {
      const { guarded } = perRequest({ authToken: AUTH });
      const response = await guarded.fetch(post("/mcp", { "x-vrm-token": VRM_USER_TOKEN }));
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe('Bearer realm="vrm-mcp"');
    });

    it("off loopback, requires X-Forwarded-Proto: https from the TLS proxy", async () => {
      const { guarded } = perRequest({
        host: "0.0.0.0",
        authToken: AUTH,
        behindTls: true,
        allowedHosts: ["mcp.example.com"]
      });
      const headers = { host: "mcp.example.com", authorization: `Bearer ${AUTH}`, "x-vrm-token": VRM_USER_TOKEN };
      const plain = await guarded.fetch(post("/mcp", headers));
      expect(plain.status).toBe(403);
      expect(await plain.json()).toEqual({ status: 403, title: "Per-request VRM credentials require HTTPS" });
      expect((await guarded.fetch(post("/mcp", { ...headers, "x-forwarded-proto": "https" }))).status).toBe(200);
    });

    // Release review 2, WS1 C3 (probe p3): on a loopback bind behind a proxy, a request whose Host
    // is public crossed the network, yet its X-VRM-Token was accepted over plain HTTP.
    it("on loopback, requires HTTPS for a request whose Host is not loopback", async () => {
      const { guarded } = perRequest({ behindTls: true, allowedHosts: ["vrm.example.com"] });
      const token = { "x-vrm-token": VRM_USER_TOKEN };
      const proxied = await guarded.fetch(post("/mcp", { ...token, host: "vrm.example.com" }));
      expect(proxied.status).toBe(403);
      expect(await proxied.json()).toEqual({ status: 403, title: "Per-request VRM credentials require HTTPS" });
      const secure = { ...token, host: "vrm.example.com", "x-forwarded-proto": "https" };
      expect((await guarded.fetch(post("/mcp", secure))).status).toBe(200);
      // A local client on the loopback Host needs no TLS.
      expect((await guarded.fetch(post("/mcp", token))).status).toBe(200);
      expect((await guarded.fetch(post("/mcp", { ...token, host: `localhost:${PORT}` }))).status).toBe(200);
      // A request head without Host never reaches the credential check.
      const head = { method: "POST", target: "/mcp", client: "127.0.0.1", secure: false };
      const headers: Record<string, string> = { "x-vrm-token": VRM_USER_TOKEN };
      const decision = guarded.admit({ ...head, header: (name: string) => headers[name] });
      expect(decision).toMatchObject({ kind: "reply", reply: { status: 403 } });
    });

    it("ignores X-VRM-Token in operator mode", async () => {
      const counting = countingFactory();
      let seen: unknown = "unset";
      const guarded = createGuardedHandler(
        (ctx) => {
          seen = ctx?.authInfo;
          return counting.factory(ctx);
        },
        LOOPBACK,
        PORT
      );
      expect((await guarded.fetch(post("/mcp", { "x-vrm-token": VRM_USER_TOKEN }))).status).toBe(200);
      expect(seen).toBeUndefined();
    });
  });

  it("does not let an idSite path injection reach VRM", async () => {
    const { factory, fake } = testServer();
    const guarded = createGuardedHandler(factory, LOOPBACK, PORT);
    const c = newClient("modern");
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${PORT}/mcp`), { fetch: viaGuard(guarded) })
    );
    const { tools } = await c.listTools();
    const siteTools = tools.filter((tool) =>
      Object.keys(tool.inputSchema.properties ?? {}).some((key) => key === "siteId" || key === "idSite")
    );
    expect(siteTools.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["vrm_get_system_overview", "vrm_get_installation_tags"])
    );
    const injections = ["1/../../users/me", "1%2F..%2Fadmin", "../1", "1?x=1", "1#x", -1, 1.5, "0x10", "1e3", ""];
    for (const tool of siteTools) {
      const key = Object.keys(tool.inputSchema.properties ?? {}).find(
        (k) => k === "siteId" || k === "idSite"
      ) as string;
      for (const value of injections) {
        const result = await c
          .callTool({ name: tool.name, arguments: { [key]: value } })
          .catch((error: unknown) => error);
        expect(result, `${tool.name} ${String(value)}`).toMatchObject({ isError: true });
      }
    }
    // Every injected value is refused at input validation, so none of them reaches VRM at all.
    expect(fake.requests).toEqual([]);
    await c.close();
  });
});

describe("constantTimeEqual", () => {
  it("compares strings", () => {
    expect(constantTimeEqual("abc", "abc")).toBe(true);
    expect(constantTimeEqual("abc", "abd")).toBe(false);
    expect(constantTimeEqual("abc", "abcd")).toBe(false);
    expect(constantTimeEqual("", "")).toBe(true);
    expect(constantTimeEqual("", "a")).toBe(false);
    expect(constantTimeEqual("\u00e9", "e")).toBe(false);
    expect(constantTimeEqual("\u00e9", "\u00e9")).toBe(true);
  });
});

describe("allowedHostSet and httpSettings", () => {
  it("adds the bound address unless it is a wildcard", () => {
    expect([...allowedHostSet({ ...LOOPBACK, host: "192.168.1.5", allowedHosts: ["mcp.example.com"] }, 8080)]).toEqual([
      "localhost:8080",
      "127.0.0.1:8080",
      "[::1]:8080",
      "mcp.example.com",
      "192.168.1.5:8080"
    ]);
    expect(allowedHostSet({ ...LOOPBACK, host: "fe80::1" }, 1).has("[fe80::1]:1")).toBe(true);
    const prebracketed = allowedHostSet({ ...LOOPBACK, host: "[fe80::2]" }, 1);
    expect(prebracketed.has("[fe80::2]:1")).toBe(true);
    expect(prebracketed.has("[[fe80::2]]:1")).toBe(false);
    expect(allowedHostSet({ ...LOOPBACK, host: "0.0.0.0" }, 1).has("0.0.0.0:1")).toBe(false);
    expect(allowedHostSet({ ...LOOPBACK, host: "::" }, 1).has("[::]:1")).toBe(false);
    expect(allowedHostSet({ ...LOOPBACK, host: "Example.Lan" }, 1).has("example.lan:1")).toBe(true);
  });

  it("fills defaults for fields a hand-built config leaves out", () => {
    expect(httpSettings(LOOPBACK)).toEqual({
      ...LOOPBACK,
      credentialMode: "operator",
      behindTls: false,
      maxBodyBytes: 1_048_576,
      rateLimitPerMinute: 300,
      drainTimeoutMs: 10_000,
      allowUnauthenticated: false
    });
    expect(httpSettings({ ...LOOPBACK, rateLimitPerMinute: 5 }).rateLimitPerMinute).toBe(5);
  });
});

describe("startHttp", () => {
  const handles: HttpHandle[] = [];
  const start = async (config: Partial<HttpConfig> = {}, factory?: HttpServerFactory, lines?: string[]) => {
    const handle = await startHttp(
      factory ?? testServer().factory,
      { ...LOOPBACK, port: 0, ...config },
      {
        ...(lines === undefined ? {} : { logger: createLogger({ level: "info", sink: (line) => lines.push(line) }) })
      }
    );
    handles.push(handle);
    return { handle, port: Number(new URL(handle.url).port) };
  };
  afterEach(async () => {
    await Promise.all(handles.splice(0).map((handle) => handle.close()));
  });

  it.each(["modern", "legacy", "legacy-2025-06-18"] as const)(
    "serves a real %s MCP client over a socket",
    async (era) => {
      const { factory, fake } = testServer();
      fake.on("GET", "/users/me", { json: ME.body });
      const { handle } = await start({}, factory);
      expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
      const client = newClient(era);
      await client.connect(new StreamableHTTPClientTransport(new URL(handle.url)));
      expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("vrm_get_user_me");
      const result = await client.callTool({ name: "vrm_get_user_me", arguments: {} });
      expect(result.isError).toBeUndefined();
      expect(fake.requestsTo("/users/me")).toHaveLength(1);
      fake.assertNoTokenLeak(result);
      await client.close();
    }
  );

  it("serves a plain SDK client with the bearer token", async () => {
    const { handle } = await start({ authToken: AUTH });
    const client = new Client({ name: "socket", version: "0" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(handle.url), {
        requestInit: { headers: { authorization: `Bearer ${AUTH}` } }
      })
    );
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("vrm_get_user_me");
    await client.close();
    expect((await fetch(handle.url, { method: "POST", body: initialize })).status).toBe(401);
  });

  it.each([
    ["/mcpx", 404],
    ["/mcp/", 404],
    ["/mcp/../x", 404],
    ["/mcp/../mcp", 404],
    ["/./mcp", 404],
    ["//mcp", 404],
    ["/MCP", 404],
    ["/%6dcp", 404],
    ["/mcp%2f", 404],
    ["/mcp%00", 404],
    ["http://127.0.0.1/mcp", 400],
    ["*", 400],
    ["/mcp", 200]
  ])("answers raw target %s with %i", async (target, expected) => {
    const counting = countingFactory();
    const { port } = await start({}, counting.factory);
    expect((await rawPost(port, target)).status).toBe(expected);
    expect(counting.calls()).toBe(expected === 200 ? 1 : 0);
  });

  it("answers health probes whatever the Host, and never with a body for HEAD", async () => {
    const { port } = await start();
    const health = await raw(port, `GET /healthz HTTP/1.1\r\nHost: 10.1.2.3:${port}\r\nConnection: close\r\n\r\n`);
    expect(health.status).toBe(200);
    expect(health.text).toContain('{"status":"ok"}');
    const head = await raw(port, `HEAD /readyz HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    expect(head.status).toBe(200);
    expect(head.text).not.toContain('ready"}');
  });

  it("enforces the body limit on a chunked body without Content-Length", async () => {
    const counting = countingFactory();
    const { port } = await start({ maxBodyBytes: 1024 }, counting.factory);
    const chunk = "x".repeat(2000);
    const response = await raw(
      port,
      `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\n` +
        `Accept: application/json, text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n` +
        `${chunk.length.toString(16)}\r\n${chunk}\r\n0\r\n\r\n`
    );
    expect(response.status).toBe(413);
    expect(counting.calls()).toBe(0);
  });

  it("serves per-request credentials over a socket", async () => {
    const fake = new FakeVrm().on("GET", "/users/me", { json: ME.body });
    fake.secrets.add(VRM_USER_TOKEN);
    const factory = createHttpServerFactory({
      config: parseConfig({}).config,
      logger: createLogger({ level: "silent" }),
      testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS, random: () => 0 }
    });
    const { handle } = await start({ credentialMode: "per-request" }, factory);
    const client = newClient("modern");
    await client.connect(
      new StreamableHTTPClientTransport(new URL(handle.url), {
        requestInit: { headers: { "x-vrm-token": VRM_USER_TOKEN } }
      })
    );
    const result = await client.callTool({ name: "vrm_get_user_me", arguments: {} });
    expect(result.isError).toBeUndefined();
    expect(fake.requests.map((request) => request.headers.get("x-authorization"))).toEqual([`Token ${VRM_USER_TOKEN}`]);
    fake.assertNoTokenLeak(result);
    await client.close();
  });

  it("survives a client that disconnects mid-body, and logs it", async () => {
    const lines: string[] = [];
    const { port, handle } = await start({}, undefined, lines);
    await new Promise<void>((resolve) => {
      const socket = netConnect(port, "127.0.0.1", () => {
        socket.write(
          `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\n` +
            `Accept: application/json, text/event-stream\r\nContent-Length: 1000\r\n\r\n{"jsonrpc":`
        );
        setTimeout(() => {
          socket.destroy();
          resolve();
        }, 50);
      });
    });
    await vi.waitFor(() => {
      expect(lines.some((line) => line.includes('"msg":"http adapter error"'))).toBe(true);
    });
    const record = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .find((r) => r.msg === "http adapter error");
    expect(record).toMatchObject({ level: "error", error: { name: "Error", message: "aborted" } });
    const health = await fetch(handle.url.replace("/mcp", "/healthz"));
    expect(health.status).toBe(200);
  });

  it("answers health probes with a fixed body and nothing about version or configuration", async () => {
    const { port } = await start({ authToken: AUTH, allowedHosts: ["mcp.example.com"] });
    for (const [path, body] of [
      ["/healthz", '{"status":"ok"}'],
      ["/readyz", '{"status":"ready"}']
    ] as const) {
      const { status, text } = await raw(port, `GET ${path} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
      expect(status).toBe(200);
      const [headers = "", payload] = text.split("\r\n\r\n");
      expect(payload).toBe(body);
      expect(headers.toLowerCase()).not.toMatch(/^(server|x-powered-by|x-version):/m);
      expect(text).not.toContain(VERSION);
      expect(text).not.toContain("mcp.example.com");
      expect(text).not.toContain(AUTH);
    }
  });

  it("closes connections whose headers arrive too slowly", async () => {
    const handle = await startHttp(
      testServer().factory,
      { ...LOOPBACK, port: 0 },
      {
        timeouts: { headersMs: 200, requestMs: 400, checkIntervalMs: 50 }
      }
    );
    handles.push(handle);
    const port = Number(new URL(handle.url).port);
    const started = Date.now();
    const result = await new Promise<string>((resolve) => {
      const socket = netConnect(port, "127.0.0.1", () => {
        socket.write(`POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n`);
      });
      let text = "";
      socket.setEncoding("latin1");
      socket.on("data", (chunk: string) => (text += chunk));
      socket.on("close", () => {
        resolve(text);
      });
    });
    expect(result).toMatch(/^HTTP\/1\.1 408/);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("logs the exact request duration from the injected clock", async () => {
    const lines: string[] = [];
    let tick = 1_000;
    const handle = await startHttp(
      testServer().factory,
      { ...LOOPBACK, port: 0 },
      {
        logger: createLogger({ level: "info", sink: (line) => lines.push(line) }),
        now: () => (tick += 7)
      }
    );
    handles.push(handle);
    await fetch(handle.url.replace("/mcp", "/healthz"));
    await vi.waitFor(() => {
      expect(lines).toHaveLength(1);
    });
    expect(JSON.parse(lines[0] as string)).toMatchObject({ route: "healthz", status: 200, durationMs: 7 });
  });

  it("writes one JSON access-log line per request without credentials", async () => {
    const lines: string[] = [];
    const { port } = await start({ authToken: AUTH }, undefined, lines);
    await rawPost(port, "/mcp", `Authorization: Bearer ${AUTH}\r\nMcp-Method: initialize\r\n`);
    await rawPost(port, `/mcp?api_key=${VRM_USER_TOKEN}`, `Authorization: Bearer ${AUTH}\r\n`);
    await rawPost(port, "/nope");
    await vi.waitFor(() => {
      expect(lines.filter((line) => line.includes('"http request"'))).toHaveLength(3);
    });
    const records = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records[0]).toMatchObject({
      level: "info",
      msg: "http request",
      route: "mcp",
      status: 200,
      method: "POST",
      client: "127.0.0.1",
      mcpMethod: "initialize"
    });
    expect(records[1]).toMatchObject({ route: "mcp", status: 400 });
    expect(records[2]).toMatchObject({ route: "other", status: 404 });
    expect(typeof records[0]?.durationMs).toBe("number");
    expect(lines.join("\n")).not.toContain(AUTH);
    expect(lines.join("\n")).not.toContain(VRM_USER_TOKEN);
  });

  it("brackets IPv6 hosts in the URL and answers to the bracketed Host", async () => {
    const { handle } = await start({ host: "::1" });
    expect(handle.url).toMatch(/^http:\/\/\[::1\]:\d+\/mcp$/);
    const client = new Client({ name: "v6", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(handle.url)));
    await client.close();
  });

  it("refuses a non-loopback address without an auth token", async () => {
    await expect(startHttp(testServer().factory, { ...LOOPBACK, host: "0.0.0.0" })).rejects.toThrow(
      "refusing to listen on 0.0.0.0 without MCP_HTTP_AUTH_TOKEN"
    );
  });

  describe("operator token behind a public host name (regression: release review WS1 F2)", () => {
    const PROXIED: HttpConfig = { ...LOOPBACK, port: 0, allowedHosts: ["mcp.example.com"] };

    it("refuses to start in operator mode without an auth token", async () => {
      await expect(startHttp(testServer().factory, PROXIED)).rejects.toThrow(
        "refusing to start: MCP_HTTP_ALLOWED_HOSTS (mcp.example.com) makes this server reachable beyond loopback"
      );
      await expect(startHttp(testServer().factory, { ...PROXIED, credentialMode: "operator" })).rejects.toThrow(
        /MCP_HTTP_ALLOW_UNAUTHENTICATED=1/
      );
    });

    it("starts with an auth token, in per-request mode, or with only loopback names, without warning", async () => {
      for (const config of [
        { ...PROXIED, authToken: AUTH },
        { ...PROXIED, credentialMode: "per-request" as const, behindTls: true },
        { ...PROXIED, allowedHosts: ["localhost:9999", "[::1]"] }
      ]) {
        const lines: string[] = [];
        const logger = createLogger({ level: "debug", sink: (line) => lines.push(line) });
        handles.push(await startHttp(testServer().factory, config, { logger }));
        expect(lines.join("\n")).not.toContain("WARNING");
      }
    });

    it("starts with a warning when the operator opts in, and serves the request anonymously", async () => {
      const lines: string[] = [];
      const logger = createLogger({ level: "debug", sink: (line) => lines.push(line) });
      const handle = await startHttp(testServer().factory, { ...PROXIED, allowUnauthenticated: true }, { logger });
      handles.push(handle);
      expect(lines.map((line) => JSON.parse(line) as { level: string; msg: string })).toContainEqual(
        expect.objectContaining({
          level: "warn",
          msg: expect.stringMatching(/^WARNING: .*MCP_HTTP_ALLOW_UNAUTHENTICATED=1 accepts that/)
        })
      );
    });
  });

  it.each([
    "",
    "   ",
    `${"a".repeat(20)} ${"b".repeat(20)}`,
    `${"a".repeat(40)}\n`,
    "a".repeat(31),
    `${"a".repeat(40)}"`,
    `${"a".repeat(40)}\\`
  ])("refuses the auth token %j", async (authToken) => {
    await expect(startHttp(testServer().factory, { ...LOOPBACK, authToken })).rejects.toThrow(
      "MCP_HTTP_AUTH_TOKEN must be at least 32 characters without whitespace"
    );
  });

  it("accepts an auth token of exactly the minimum length", async () => {
    const handle = await startHttp(testServer().factory, { ...LOOPBACK, port: 0, authToken: "a".repeat(32) });
    handles.push(handle);
    expect(handle.url).toMatch(/^http:/);
  });

  it("starts operator mode off loopback with a bearer token and without MCP_HTTP_BEHIND_TLS", async () => {
    const handle = await startHttp(testServer().factory, { ...LOOPBACK, port: 0, host: "0.0.0.0", authToken: AUTH });
    handles.push(handle);
    expect(handle.url).toMatch(/^http:\/\/0\.0\.0\.0:\d+\/mcp$/);
  });

  it("off loopback, admits per-request credentials only with X-Forwarded-Proto: https", async () => {
    const counting = countingFactory();
    const handle = await startHttp(counting.factory, {
      ...LOOPBACK,
      port: 0,
      host: "0.0.0.0",
      authToken: AUTH,
      credentialMode: "per-request",
      behindTls: true,
      allowedHosts: ["mcp.example.com"]
    });
    handles.push(handle);
    const port = Number(new URL(handle.url).port);
    const send = (proto: string | undefined) =>
      raw(
        port,
        `POST /mcp HTTP/1.1\r\nHost: mcp.example.com\r\nContent-Type: application/json\r\n` +
          `Accept: application/json, text/event-stream\r\nAuthorization: Bearer ${AUTH}\r\n` +
          `X-VRM-Token: ${VRM_USER_TOKEN}\r\n${proto === undefined ? "" : `X-Forwarded-Proto: ${proto}\r\n`}` +
          `Content-Length: ${initialize.length}\r\nConnection: close\r\n\r\n${initialize}`
      );
    expect((await send(undefined)).status).toBe(403);
    expect((await send("http")).status).toBe(403);
    expect((await send("HTTPS ")).status).toBe(403);
    expect(counting.calls()).toBe(0);
    expect((await send("https")).status).toBe(200);
    expect(counting.calls()).toBe(1);
  });

  it("refuses per-request credentials off loopback unless behind TLS", async () => {
    const config: HttpConfig = {
      ...LOOPBACK,
      port: 0,
      host: "0.0.0.0",
      authToken: AUTH,
      credentialMode: "per-request"
    };
    await expect(startHttp(testServer().factory, config)).rejects.toThrow(
      "refusing per-request VRM credentials on 0.0.0.0 without MCP_HTTP_BEHIND_TLS=1"
    );
    const handle = await startHttp(testServer().factory, { ...config, behindTls: true });
    handles.push(handle);
    expect(handle.url).toMatch(/^http:\/\/0\.0\.0\.0:\d+\/mcp$/);
  });

  it("refuses per-request credentials on loopback served under a public host unless behind TLS (WS1 C3)", async () => {
    const config: HttpConfig = {
      ...LOOPBACK,
      port: 0,
      allowedHosts: ["localhost:3000", "vrm.example.com"],
      credentialMode: "per-request"
    };
    await expect(startHttp(testServer().factory, config)).rejects.toThrow(
      "refusing per-request VRM credentials on vrm.example.com without MCP_HTTP_BEHIND_TLS=1"
    );
    handles.push(await startHttp(testServer().factory, { ...config, behindTls: true }));
    handles.push(await startHttp(testServer().factory, { ...config, allowedHosts: ["localhost:3000"] }));
  });

  it("reports a port that is already taken", async () => {
    const { port } = await start();
    await expect(startHttp(testServer().factory, { ...LOOPBACK, port })).rejects.toThrow(/EADDRINUSE/);
  });

  describe("graceful drain", () => {
    function gated() {
      const { factory, fake } = testServer();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => (release = resolve));
      fake.on("GET", "/users/me", async () => {
        await gate;
        return { json: ME.body };
      });
      return { factory, fake, release };
    }

    it("finishes in-flight requests, refuses new connections, then closes", async () => {
      const { factory, fake, release } = gated();
      const handle = await startHttp(factory, { ...LOOPBACK, port: 0 });
      const client = new Client({ name: "drain", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(handle.url)));
      const call = client.callTool({ name: "vrm_get_user_me", arguments: {} });
      await vi.waitFor(() => {
        expect(fake.requestsTo("/users/me")).toHaveLength(1);
      });
      // Another request finishing while the first is still in flight does not end the drain early.
      expect((await fetch(handle.url.replace("/mcp", "/healthz"))).status).toBe(200);
      let closed = false;
      const closing = handle.close().then(() => (closed = true));
      await expect(fetch(handle.url.replace("/mcp", "/healthz"))).rejects.toThrow("fetch failed");
      expect(closed).toBe(false);
      release();
      expect((await call).isError).toBeUndefined();
      await closing;
      expect(closed).toBe(true);
    });

    it("answers 503 to requests pipelined behind an in-flight one, then closes", async () => {
      const handle = await startHttp(testServer().factory, { ...LOOPBACK, port: 0, drainTimeoutMs: 60_000 });
      const port = Number(new URL(handle.url).port);
      const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
      let text = "";
      const socket = netConnect(port, "127.0.0.1");
      socket.setEncoding("latin1");
      socket.on("data", (chunk: string) => (text += chunk));
      const ended = new Promise<void>((resolve) =>
        socket.on("close", () => {
          resolve();
        })
      );
      await new Promise<void>((resolve) =>
        socket.on("connect", () => {
          resolve();
        })
      );
      // Request A is in flight until its body is complete.
      socket.write(
        `POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\n` +
          `Accept: application/json, text/event-stream\r\nMCP-Protocol-Version: 2025-11-25\r\n` +
          `Content-Length: ${body.length}\r\n\r\n${body.slice(0, 5)}`
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      const closing = handle.close();
      await new Promise((resolve) => setTimeout(resolve, 50));
      socket.write(
        `${body.slice(5)}POST /mcp HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nContent-Type: application/json\r\n` +
          `Content-Length: ${body.length}\r\n\r\n${body}`
      );
      await ended;
      await closing;
      const statuses = [...text.matchAll(/HTTP\/1\.1 (\d{3})/g)].map((match) => match[1]);
      expect(statuses[0]).toBe("200");
      expect(statuses[1]).toBe("503");
      expect(text).toContain('"title":"Server is shutting down"');
    });

    it("closes at once when idle", async () => {
      const { handle } = await start();
      await fetch(handle.url.replace("/mcp", "/healthz"));
      const started = Date.now();
      await handle.close();
      expect(Date.now() - started).toBeLessThan(1000);
    });

    it("cuts in-flight requests after the drain timeout", async () => {
      const { factory } = gated();
      const handle = await startHttp(factory, { ...LOOPBACK, port: 0, drainTimeoutMs: 50 });
      const client = new Client({ name: "drain", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(handle.url)));
      const call = client.callTool({ name: "vrm_get_user_me", arguments: {} }).catch((error: unknown) => error);
      await new Promise((resolve) => setTimeout(resolve, 50));
      await handle.close();
      expect(await call).toMatchObject({ name: "TypeError", message: "fetch failed" });
    });

    it("a second close while draining closes every connection at once", async () => {
      const { factory, fake } = gated();
      const handle = await startHttp(factory, { ...LOOPBACK, port: 0, drainTimeoutMs: 60_000 });
      const client = new Client({ name: "drain", version: "0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(handle.url)));
      const call = client.callTool({ name: "vrm_get_user_me", arguments: {} }).catch((error: unknown) => error);
      await vi.waitFor(() => {
        expect(fake.requestsTo("/users/me")).toHaveLength(1);
      });
      const first = handle.close();
      const started = Date.now();
      await handle.close();
      await first;
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await call).toMatchObject({ name: "TypeError", message: "fetch failed" });
    });
  });

  fcTest.prop(
    [
      fc.oneof(
        fc.webPath(),
        fc.stringMatching(/^\/[\x21-\x7e]{0,40}$/),
        fc.constantFrom("/mcp?token=a", "/mcp?x=1", "//mcp", "/mcp/../mcp", "/healthz", "/readyz")
      ),
      fc.constantFrom("GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH", "FOO"),
      fc.constantFrom("127.0.0.1", "localhost", "evil.example", "", "[::1]"),
      fc.option(fc.constantFrom("null", "http://localhost:1", "https://evil.example", "file://x", "\u00ff"), {
        nil: undefined
      }),
      fc.option(fc.stringMatching(/^[\x20-\x7e]{0,60}$/), { nil: undefined })
    ],
    { numRuns: 60 }
  )(
    "raw fuzz: never 5xx, and the MCP handler only sees fully admitted requests",
    async (target, method, host, origin, authorization) => {
      const counting = countingFactory();
      const handle = await startHttp(counting.factory, { ...LOOPBACK, port: 0, authToken: AUTH });
      try {
        const port = Number(new URL(handle.url).port);
        const headers =
          `Host: ${host}:${port}\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\n` +
          (origin === undefined ? "" : `Origin: ${origin}\r\n`) +
          (authorization === undefined ? "" : `Authorization: ${authorization}\r\n`);
        const { status } = await raw(
          port,
          `${method} ${target} HTTP/1.1\r\n${headers}Content-Length: ${initialize.length}\r\nConnection: close\r\n\r\n${initialize}`
        );
        expect(status).toBeGreaterThanOrEqual(200);
        expect(status).toBeLessThan(500);
        expect(counting.calls()).toBe(0);
      } finally {
        await handle.close();
      }
    }
  );
});

describe("HttpServerFactory", () => {
  it("accepts plain zero-argument factories (what createServerFactory returns)", () => {
    const zeroArg: () => McpServer = testServer().factory;
    const accepted: HttpServerFactory = zeroArg;
    expect(accepted({ era: "modern" }).isConnected()).toBe(false);
  });
});
