/**
 * The hosted Worker, driven through its Workers-compatible fetch handler (no wrangler, no
 * network): real SDK clients of both eras, the full rejection matrix, a fuzz over requests, and
 * the no-token-in-output and no-token-in-logs guarantees.
 */
import { fc, test as fcTest } from "@fast-check/vitest";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { newClient } from "../../test/support/clients.js";
import { FAKE_BASE_URLS, FakeVrm } from "../../test/support/fake-vrm.js";
import { loadFixture } from "../../test/support/fixtures.js";
import worker, { authenticateHosted, createWorker } from "./index.js";
import type { Era } from "../../test/support/clients.js";
import type { RequestHead } from "../transports/http/admission.js";
import type { WorkerHandler } from "./index.js";

const HOSTNAME = "vrm-mcp.example.workers.dev";
const URL_MCP = `https://${HOSTNAME}/mcp`;
const ACCESS_TOKEN = "f".repeat(64);
const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJ1aWQiOjIyfQ.c2lnbmF0dXJl";
const ENV = { MCP_PUBLIC_HOSTNAME: HOSTNAME, MCP_ALLOWED_ORIGINS: "https://claude.ai", LOG_LEVEL: "debug" };
const ME = loadFixture("users", "me");

const initialize = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } }
});

function setup(env: Record<string, unknown> = ENV, now?: () => number) {
  const fake = new FakeVrm().on("GET", "/users/me", { json: ME.body });
  fake.secrets.add(ACCESS_TOKEN);
  fake.secrets.add(JWT);
  const logs: string[] = [];
  const handler = createWorker({
    testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS, random: () => 0 },
    sink: (line) => logs.push(line),
    ...(now === undefined ? {} : { now })
  });
  const call = (request: Request) => handler.fetch(request, env);
  return { fake, logs, handler, call };
}

function post(headers: Record<string, string> = {}, url = URL_MCP, body = initialize): Request {
  return new Request(url, {
    method: "POST",
    headers: {
      host: HOSTNAME,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "cf-connecting-ip": "203.0.113.7",
      ...headers
    },
    body
  });
}

async function connect(handler: WorkerHandler, era: Era, headers: Record<string, string>) {
  const client = newClient(era);
  await client.connect(
    new StreamableHTTPClientTransport(new URL(URL_MCP), {
      fetch: (url, init) => {
        const merged = new Headers(init?.headers);
        merged.set("host", HOSTNAME);
        return handler.fetch(new Request(url, { ...init, headers: merged }), ENV);
      },
      requestInit: { headers }
    })
  );
  return client;
}

describe("hosted Worker", () => {
  describe.each(["modern", "legacy"] as const)("%s client", (era) => {
    it.each([
      ["Authorization: Token", { authorization: `Token ${ACCESS_TOKEN}` }, `Token ${ACCESS_TOKEN}`],
      ["Authorization: Bearer (access token)", { authorization: `Bearer ${ACCESS_TOKEN}` }, `Token ${ACCESS_TOKEN}`],
      ["Authorization: Bearer (JWT)", { authorization: `Bearer ${JWT}` }, `Bearer ${JWT}`],
      ["x-api-key", { "x-api-key": ACCESS_TOKEN }, `Token ${ACCESS_TOKEN}`]
    ])("forwards the caller's token from %s to VRM as X-Authorization", async (_label, headers, expected) => {
      const { fake, handler, logs } = setup();
      const client = await connect(handler, era, headers);
      const result = await client.callTool({ name: "vrm_get_user_me", arguments: {} });
      expect(result.isError).toBeUndefined();
      expect(fake.requests.map((request) => request.headers.get("x-authorization"))).toEqual([expected]);
      fake.assertNoTokenLeak(result);
      expect(logs.join("\n")).not.toContain(ACCESS_TOKEN);
      expect(logs.join("\n")).not.toContain(JWT);
      expect(logs.some((line) => line.includes('"msg":"http request"'))).toBe(true);
      await client.close();
    });
  });

  it("keeps two callers' data apart", async () => {
    const fake = new FakeVrm().on("GET", "/users/me", (request) => ({
      json: {
        ...(ME.body as object),
        user: { ...(ME.body as { user: object }).user, name: request.headers.get("x-authorization")?.slice(-4) }
      }
    }));
    const handler = createWorker({ testOnly: { fetch: fake.fetch, baseUrls: FAKE_BASE_URLS }, sink: () => undefined });
    const alice = await connect(handler, "modern", { "x-api-key": "a".repeat(40) });
    const bob = await connect(handler, "modern", { "x-api-key": "b".repeat(40) });
    const name = async (c: typeof alice) =>
      ((await c.callTool({ name: "vrm_get_user_me", arguments: {} })).structuredContent as { data: { name: string } })
        .data.name;
    expect(await name(alice)).toBe("aaaa");
    expect(await name(bob)).toBe("bbbb");
    expect(await name(alice)).toBe("aaaa");
  });

  it.each([
    ["no credential", {}, 401, "Missing or malformed VRM token"],
    ["a malformed credential", { authorization: "Token short" }, 401, "Missing or malformed VRM token"],
    ["an unknown scheme", { authorization: `Basic ${ACCESS_TOKEN}` }, 401, "Missing or malformed VRM token"],
    [
      "both headers",
      { authorization: `Token ${ACCESS_TOKEN}`, "x-api-key": ACCESS_TOKEN },
      400,
      "Send the VRM token in one header only"
    ],
    ["a foreign Host", { host: "evil.example" }, 403, "Host not allowed"],
    ["the Host on another port", { host: `${HOSTNAME}:8443` }, 403, "Host not allowed"],
    ["Origin null", { origin: "null" }, 403, "Origin not allowed"],
    ["a foreign Origin", { origin: "https://evil.example" }, 403, "Origin not allowed"],
    ["an http Origin of the own host", { origin: `http://${HOSTNAME}` }, 403, "Origin not allowed"]
  ])("refuses %s", async (_label, headers, status, title) => {
    const { call, fake } = setup();
    const response = await call(post(headers));
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ status, title });
    expect(fake.requests).toHaveLength(0);
  });

  it("sends WWW-Authenticate with the Token scheme on 401", async () => {
    const { call } = setup();
    expect((await call(post())).headers.get("www-authenticate")).toBe('Token realm="vrm-mcp"');
  });

  it("accepts its own Host with :443 and the allowed origins", async () => {
    const { call } = setup();
    const auth = { authorization: `Token ${ACCESS_TOKEN}` };
    expect((await call(post({ ...auth, host: `${HOSTNAME}:443` }))).status).toBe(200);
    expect((await call(post({ ...auth, origin: `https://${HOSTNAME}` }))).status).toBe(200);
    expect((await call(post({ ...auth, origin: "https://Claude.ai" }))).status).toBe(200);
  });

  it("never reads a token from the query string", async () => {
    const { call, fake, logs } = setup();
    for (const name of ["token", "api_key", "key", "access_token", "authorization"]) {
      const response = await call(post({}, `${URL_MCP}?${name}=${ACCESS_TOKEN}`));
      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(ACCESS_TOKEN);
    }
    expect(fake.requests).toHaveLength(0);
    expect(logs.join("\n")).not.toContain(ACCESS_TOKEN);
  });

  it("refuses plain HTTP so tokens are never accepted unencrypted", async () => {
    const { call } = setup();
    const response = await call(post({ authorization: `Token ${ACCESS_TOKEN}` }, `http://${HOSTNAME}/mcp`));
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ status: 403, title: "HTTPS required" });
  });

  it("answers 404, 405, health and readiness like the Node entry", async () => {
    const { call } = setup();
    expect((await call(post({}, `https://${HOSTNAME}/mcpx`))).status).toBe(404);
    expect((await call(new Request(URL_MCP, { headers: { host: HOSTNAME } }))).status).toBe(405);
    const health = await call(new Request(`https://${HOSTNAME}/healthz`));
    expect(await health.json()).toEqual({ status: "ok" });
    expect((await call(new Request(`https://${HOSTNAME}/readyz`))).status).toBe(200);
  });

  it("rate limits per CF-Connecting-IP", async () => {
    const { call } = setup({ ...ENV, MCP_HTTP_RATE_LIMIT: "2" }, () => 0);
    const auth = { authorization: `Token ${ACCESS_TOKEN}` };
    expect((await call(post(auth))).status).toBe(200);
    expect((await call(post(auth))).status).toBe(200);
    const limited = await call(post(auth));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("30");
    expect((await call(post({ ...auth, "cf-connecting-ip": "198.51.100.1" }))).status).toBe(200);
    const unknown = post(auth);
    unknown.headers.delete("cf-connecting-ip");
    expect((await call(unknown)).status).toBe(200);
  });

  it("reports SDK-level rejections as warnings without the token", async () => {
    const { call, logs } = setup();
    const response = await call(post({ authorization: `Token ${ACCESS_TOKEN}`, "content-type": "text/plain" }));
    expect(response.status).toBe(415);
    expect(logs.some((line) => line.includes('"level":"warn","msg":"mcp handler error"'))).toBe(true);
    expect(logs.join("\n")).not.toContain(ACCESS_TOKEN);
  });

  it("enforces the body limit", async () => {
    const { call } = setup({ ...ENV, MCP_HTTP_MAX_BODY_BYTES: "1024" });
    const big = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping", params: { pad: "x".repeat(2000) } });
    expect((await call(post({ authorization: `Token ${ACCESS_TOKEN}` }, URL_MCP, big))).status).toBe(413);
  });

  it("answers 503 while misconfigured, logs why without secrets, and recovers once fixed", async () => {
    const { handler, logs } = setup();
    const broken = await handler.fetch(post(), { VRM_TOKEN: "operator-secret-value" });
    expect(broken.status).toBe(503);
    expect(await broken.json()).toEqual({ status: 503, title: "Server is misconfigured" });
    expect(logs).toHaveLength(1);
    expect(JSON.parse(logs[0] as string)).toMatchObject({ level: "error", msg: "worker configuration invalid" });
    expect(logs[0]).toContain("MCP_PUBLIC_HOSTNAME");
    expect(logs[0]).not.toContain("operator-secret-value");
    expect((await handler.fetch(post({ authorization: `Token ${ACCESS_TOKEN}` }), ENV)).status).toBe(200);
  });

  it("logs to console.error by default", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const handler = createWorker();
      expect((await handler.fetch(new Request(`https://${HOSTNAME}/healthz`), {})).status).toBe(503);
      expect(String(spy.mock.calls.at(-1)?.[0])).toContain("worker configuration invalid");
      expect((await handler.fetch(new Request(`https://${HOSTNAME}/healthz`), ENV)).status).toBe(200);
      expect(String(spy.mock.calls.at(-1)?.[0])).toContain('"msg":"http request"');
    } finally {
      spy.mockRestore();
    }
  });

  it("exports a Workers module whose fetch handler serves requests", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const response = await worker.fetch(new Request(`https://${HOSTNAME}/healthz`), ENV);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "ok" });
    } finally {
      spy.mockRestore();
    }
  });

  it("writes one access record per request at info level, without credentials", async () => {
    const times: number[] = [];
    const now = () => {
      times.push(1000 + times.length * 5);
      return times.at(-1) as number;
    };
    const { call, logs } = setup({ ...ENV, LOG_LEVEL: "info" }, now);
    const response = await call(post({ authorization: "Token short", "mcp-method": "tools/call", "mcp-name": "x y" }));
    expect(response.status).toBe(401);
    expect(logs).toHaveLength(1);
    const { ts: _ts, ...record } = JSON.parse(logs[0] as string) as Record<string, unknown>;
    expect(record).toEqual({
      level: "info",
      msg: "http request",
      method: "POST",
      route: "mcp",
      status: 401,
      durationMs: (times.at(-1) as number) - (times[0] as number),
      client: "203.0.113.7",
      mcpMethod: "tools/call"
    });
  });

  fcTest.prop(
    [
      fc.oneof(fc.webPath(), fc.constantFrom("/mcp", "/mcp?token=x", "/mcpx", "/healthz")),
      fc.constantFrom("GET", "POST", "PUT", "DELETE", "OPTIONS", "PATCH"),
      fc.constantFrom(HOSTNAME, `${HOSTNAME}:443`, "evil.example", "localhost"),
      fc.dictionary(
        fc.constantFrom("origin", "authorization", "x-api-key", "content-length"),
        fc.stringMatching(/^[\x20-\x7e]{0,80}$/)
      )
    ],
    { numRuns: 150 }
  )("fuzz: never 5xx, never reaches VRM without a well-formed token", async (path, method, host, headers) => {
    const { call, fake } = setup();
    const init: RequestInit = { method, headers: { ...headers, host } };
    if (method !== "GET") init.body = initialize;
    let request: Request;
    try {
      request = new Request(`https://${HOSTNAME}${path}`, init);
    } catch {
      return; // not a request the runtime would deliver
    }
    const response = await call(request);
    expect(response.status).toBeLessThan(500);
    expect(fake.requests).toHaveLength(0);
  });
});

describe("authenticateHosted", () => {
  const head = (headers: Record<string, string>, secure = true): RequestHead => ({
    method: "POST",
    target: "/mcp",
    header: (name) => headers[name],
    client: "x",
    secure
  });

  it("prefers neither header: exactly one must be present", () => {
    expect(authenticateHosted(head({ "x-api-key": ACCESS_TOKEN }))).toMatchObject({ ok: true });
    expect(authenticateHosted(head({ authorization: `Token ${ACCESS_TOKEN}` }))).toMatchObject({ ok: true });
    expect(authenticateHosted(head({ "x-api-key": "bad key" }))).toMatchObject({ ok: false, reply: { status: 401 } });
    expect(authenticateHosted(head({ "x-api-key": ACCESS_TOKEN }, false))).toMatchObject({
      ok: false,
      reply: { status: 403 }
    });
  });
});
