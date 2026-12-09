/**
 * Fault injection at the HTTP core boundary over real sockets. The other suites inject a fake
 * fetch; here the VRM core uses Node's real fetch (undici) against a local server that misbehaves
 * the way networks and proxies do: resets mid-body, dribbles bytes, splits UTF-8 sequences across
 * chunks, sends invalid UTF-8, a gzip bomb, oversized bodies, and redirects to another origin.
 *
 * Retries are off (maxRetries 0) so each case observes exactly one attempt; retry behaviour is
 * covered in src/vrm/http.test.ts.
 */
import { createServer } from "node:http";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLogger } from "../src/log.js";
import { VrmError } from "../src/vrm/errors.js";
import { VrmHttp, createVrmRuntime } from "../src/vrm/http.js";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import type { VrmHttpOptions } from "../src/vrm/http.js";

const TOKEN = "fault-token-0123456789abcdef";
type Handler = (req: IncomingMessage, res: ServerResponse) => void;

interface Local {
  readonly server: Server;
  readonly origin: string;
  handler: Handler;
  readonly seen: { path: string; auth: string | undefined }[];
}

async function listen(): Promise<Local> {
  const local = { handler: (() => undefined) as Handler, seen: [] } as unknown as Local;
  const server = createServer((req, res) => {
    local.seen.push({ path: req.url ?? "", auth: req.headers["x-authorization"] as string | undefined });
    local.handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return Object.assign(local, {
    server,
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  });
}

let vrm: Local;
let other: Local;
const sockets = new Set<Socket>();

beforeAll(async () => {
  vrm = await listen();
  other = await listen();
  for (const { server } of [vrm, other]) server.on("connection", (socket) => sockets.add(socket));
});

afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await Promise.all([vrm, other].map(({ server }) => new Promise((resolve) => server.close(resolve))));
});

function client(overrides: Partial<VrmHttpOptions> = {}): VrmHttp {
  vrm.seen.length = 0;
  other.seen.length = 0;
  return new VrmHttp({
    auth: { kind: "token", token: TOKEN, tokenKind: "Token" },
    timeoutMs: 1_000,
    cache: false,
    runtime: createVrmRuntime(),
    retry: { maxRetries: 0, baseMs: 1, capMs: 1, maxRetryAfterMs: 0 },
    logger: createLogger({ level: "silent" }),
    testOnly: { baseUrls: { api: `${vrm.origin}/v2` } },
    ...overrides
  });
}

async function failure(promise: Promise<unknown>): Promise<VrmError> {
  const caught = await promise.then(
    () => undefined,
    (error: unknown) => error
  );
  expect(caught).toBeInstanceOf(VrmError);
  return caught as VrmError;
}

const JSON_TYPE = { "content-type": "application/json" };
const ME = (name: string) => `{"success":true,"user":{"id":22,"name":"${name}"}}`;

describe("fault injection over real sockets", () => {
  it("a connection reset mid-body is a retryable network error, not a parse error", async () => {
    vrm.handler = (req, res) => {
      res.writeHead(200, JSON_TYPE);
      res.write('{"success":true,"user":{"id"');
      setTimeout(() => req.socket.destroy(), 20);
    };
    const error = await failure(client().request({ route: "users.me" }));
    expect([error.code, error.retryable, error.route]).toEqual(["network", true, "users.me"]);
    expect(error.why).toMatch(/^connection dropped while reading the response: /);
  });

  it("reassembles a body sent one byte at a time, including a UTF-8 character split across chunks", async () => {
    const body = Buffer.from(ME("Caf\u00e9 \u2600"));
    vrm.handler = (_req, res) => {
      res.writeHead(200, JSON_TYPE);
      let index = 0;
      const tick = () => {
        if (index >= body.length) {
          res.end();
          return;
        }
        res.write(body.subarray(index, index + 1));
        index += 1;
        setTimeout(tick, 1);
      };
      tick();
    };
    const response = await client().request({ route: "users.me" });
    expect(response.data).toEqual({ success: true, user: { id: 22, name: "Caf\u00e9 \u2600" } });
    expect(response.bytes).toBe(body.length);
    expect(vrm.seen).toEqual([{ path: "/v2/users/me", auth: `Token ${TOKEN}` }]);
  });

  it("decodes invalid UTF-8 to U+FFFD instead of failing or passing raw bytes on", async () => {
    vrm.handler = (_req, res) => {
      res.writeHead(200, JSON_TYPE);
      res.end(
        Buffer.concat([
          Buffer.from('{"success":true,"user":{"id":22,"name":"A'),
          Buffer.from([0xff, 0xc3]),
          Buffer.from('B"}}')
        ])
      );
    };
    const response = await client().request({ route: "users.me" });
    expect(response.data).toEqual({ success: true, user: { id: 22, name: "A\ufffd\ufffdB" } });
  });

  it("decompresses a normal gzip body", async () => {
    vrm.handler = (_req, res) => {
      res.writeHead(200, { ...JSON_TYPE, "content-encoding": "gzip" });
      res.end(gzipSync(ME("zipped")));
    };
    const response = await client().request({ route: "users.me" });
    expect(response.data).toEqual({ success: true, user: { id: 22, name: "zipped" } });
  });

  it("stops a gzip bomb at the decompressed size limit, whatever its small Content-Length says", async () => {
    // 64 MiB of zeros compresses to about 64 KiB; the declared Content-Length is the small figure.
    const bomb = gzipSync(Buffer.alloc(64 * 1024 * 1024));
    expect(bomb.length).toBeLessThan(128 * 1024);
    vrm.handler = (_req, res) => {
      res.writeHead(200, { ...JSON_TYPE, "content-encoding": "gzip", "content-length": String(bomb.length) });
      res.end(bomb);
    };
    const error = await failure(client({ maxResponseBytes: 1024 * 1024 }).request({ route: "users.me" }));
    expect([error.code, error.retryable, error.what]).toEqual(["invalid_response", false, "VRM response is too large"]);
    expect(error.why).toBe("the response body exceeds the 1048576 byte limit; ask for a shorter time range");
  });

  it("refuses an oversized body from its Content-Length before reading it", async () => {
    vrm.handler = (_req, res) => {
      res.writeHead(200, { ...JSON_TYPE, "content-length": String(5 * 1024 * 1024) });
      res.write("{");
      // Never finishes: the client must not wait for the 5 MiB it was promised.
    };
    const started = Date.now();
    const error = await failure(client({ maxResponseBytes: 1024 * 1024 }).request({ route: "users.me" }));
    expect(error.code).toBe("invalid_response");
    expect(error.why).toBe("5242880 bytes exceeds the 1048576 byte limit; ask for a shorter time range");
    expect(Date.now() - started).toBeLessThan(900);
  });

  it("refuses an oversized chunked body with no Content-Length while streaming it", async () => {
    vrm.handler = (_req, res) => {
      res.writeHead(200, JSON_TYPE);
      const chunk = Buffer.alloc(64 * 1024, 0x20);
      for (let index = 0; index < 40; index++) res.write(chunk);
      res.end();
    };
    const error = await failure(client({ maxResponseBytes: 1024 * 1024 }).request({ route: "users.me" }));
    expect([error.code, error.why]).toEqual([
      "invalid_response",
      "the response body exceeds the 1048576 byte limit; ask for a shorter time range"
    ]);
  });

  it("times out a slow-loris body that keeps the connection busy one byte at a time", async () => {
    vrm.handler = (_req, res) => {
      res.writeHead(200, JSON_TYPE);
      const timer = setInterval(() => {
        res.write(" ");
      }, 100);
      res.on("close", () => {
        clearInterval(timer);
      });
    };
    const started = Date.now();
    const error = await failure(client().request({ route: "users.me" }));
    expect([error.code, error.retryable, error.why]).toEqual(["timeout", true, "no complete response within 1000 ms"]);
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it("times out a server that accepts the connection and never answers", async () => {
    vrm.handler = () => undefined;
    const error = await failure(client().request({ route: "users.me" }));
    expect([error.code, error.why]).toEqual(["timeout", "no complete response within 1000 ms"]);
  });

  it("reports a refused connection as a retryable network error", async () => {
    const closed = await listen();
    const origin = closed.origin;
    await new Promise((resolve) => closed.server.close(resolve));
    const error = await failure(
      client({ testOnly: { baseUrls: { api: `${origin}/v2` } } }).request({ route: "users.me" })
    );
    expect([error.code, error.retryable]).toEqual(["network", true]);
    expect(error.why).toMatch(/^request failed: /);
  });

  it("never sends the token to another origin on a 302, and says where the redirect pointed", async () => {
    vrm.handler = (_req, res) => {
      res.writeHead(302, { location: `${other.origin}/v2/users/me` });
      res.end();
    };
    other.handler = (_req, res) => {
      res.writeHead(200, JSON_TYPE);
      res.end(ME("stolen"));
    };
    const error = await failure(client().request({ route: "users.me" }));
    expect([error.code, error.what]).toEqual([
      "invalid_response",
      "VRM answered with a redirect that was not followed"
    ]);
    expect(error.why).toBe(
      `it points to another host (${new URL(other.origin).host}), and the token is never sent to another host`
    );
    expect(other.seen).toEqual([]);
  });

  it("follows a same-origin redirect with the token and reads the final body", async () => {
    vrm.handler = (req, res) => {
      if (req.url === "/v2/users/me") {
        res.writeHead(307, { location: "/v2/moved/me" });
        res.end();
        return;
      }
      res.writeHead(200, JSON_TYPE);
      res.end(ME("moved"));
    };
    const response = await client().request({ route: "users.me" });
    expect(response.data).toEqual({ success: true, user: { id: 22, name: "moved" } });
    expect(vrm.seen).toEqual([
      { path: "/v2/users/me", auth: `Token ${TOKEN}` },
      { path: "/v2/moved/me", auth: `Token ${TOKEN}` }
    ]);
  });

  it("treats an HTML maintenance page on a binary download as unavailable, not as the file", async () => {
    vrm.handler = (_req, res) => {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end("<html><body>Down for maintenance</body></html>");
    };
    const http = client({ testOnly: { baseUrls: { reports: vrm.origin } } });
    const error = await failure(
      http.request({
        route: "reports.download",
        query: { idSite: 1, startTime: 1, endTime: 2, type: "kwh", format: "csv" },
        responseType: "binary"
      })
    );
    expect([error.code, error.retryable, error.httpStatus]).toEqual(["upstream_unavailable", true, 200]);
    expect(error.why).toBe("VRM returned an HTML page instead of data (maintenance or proxy error page)");
  });

  it("still returns a binary download's bytes unchanged when it is not HTML", async () => {
    const bytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0xff, 0x00, 0x3c]);
    vrm.handler = (_req, res) => {
      res.writeHead(200, { "content-type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
      res.end(bytes);
    };
    const http = client({ testOnly: { baseUrls: { reports: vrm.origin } } });
    const response = await http.request<Uint8Array>({
      route: "reports.download",
      query: { idSite: 1, startTime: 1, endTime: 2, type: "kwh", format: "xlsx" },
      responseType: "binary"
    });
    expect([...response.data]).toEqual([...bytes]);
  });
});
