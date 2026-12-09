import { fc, test as fcTest } from "@fast-check/vitest";
import { describe, expect, it } from "vitest";
import {
  HEALTH_PATH,
  MCP_PATH,
  READY_PATH,
  accessRecord,
  admit,
  handlerOptions,
  originMatches,
  parseTarget,
  problem,
  routeOf,
  safeLabel,
  toResponse
} from "./admission.js";
import { credentialAuthInfo } from "./credentials.js";
import { ClientRateLimiter } from "./rate-limit.js";
import type { AdmissionPolicy, AuthDecision, RequestHead } from "./admission.js";

const HOST = "127.0.0.1:3000";
const AUTH_INFO = credentialAuthInfo({ token: "vrm-token-123456", kind: "Token" });

function head(
  overrides: Partial<Omit<RequestHead, "header">> & { headers?: Record<string, string> } = {}
): RequestHead {
  const headers: Record<string, string> = { host: HOST, ...overrides.headers };
  return {
    method: overrides.method ?? "POST",
    target: overrides.target ?? MCP_PATH,
    header: (name) => headers[name],
    client: overrides.client ?? "10.0.0.1",
    secure: overrides.secure ?? false
  };
}

function policy(overrides: Partial<AdmissionPolicy> = {}): AdmissionPolicy & { authCalls: number } {
  const state = {
    authCalls: 0,
    hostAllowed: (host: string) => host === HOST,
    originAllowed: (origin: string) => origin === "http://localhost:5173",
    limiter: new ClientRateLimiter(1_000),
    maxBodyBytes: 100,
    authenticate: (): AuthDecision => {
      state.authCalls++;
      return { ok: true, authInfo: AUTH_INFO };
    },
    isReady: () => true,
    now: () => 0,
    ...overrides
  };
  return state;
}

const status = (h: RequestHead, p: AdmissionPolicy = policy()) => {
  const decision = admit(h, p);
  return decision.kind === "reply" ? decision.reply.status : "mcp";
};

describe("parseTarget", () => {
  it.each([
    ["/mcp", "/mcp"],
    ["/mcp?x=1", "/mcp"],
    ["/mcp#frag", "/mcp"],
    ["/mcp/../x", "/mcp/../x"],
    ["/%6dcp", "/%6dcp"],
    ["//mcp", "//mcp"]
  ])("keeps the raw path of %s", (target, path) => {
    expect(parseTarget(target)?.path).toBe(path);
  });

  it("exposes query parameters", () => {
    expect([...(parseTarget("/mcp?a=1&b=2")?.params.keys() ?? [])]).toEqual(["a", "b"]);
  });

  it.each(["", "*", "mcp", "http://evil.example/mcp", "\\\\mcp"])("rejects the non-origin-form target %j", (target) => {
    expect(parseTarget(target)).toBeUndefined();
  });

  it("rejects a target the URL parser refuses", () => {
    // A lone surrogate path is fine for URL; an invalid port in a protocol-relative target is not.
    expect(parseTarget("//host:99999/mcp")).toBeUndefined();
  });
});

describe("routeOf", () => {
  it.each([
    [MCP_PATH, "mcp"],
    [HEALTH_PATH, "healthz"],
    [READY_PATH, "readyz"],
    ["/mcpx", "other"],
    ["/mcp/", "other"],
    ["/MCP", "other"],
    ["/healthz/", "other"]
  ])("%s is %s", (path, route) => {
    expect(routeOf(path)).toBe(route);
  });
});

describe("originMatches", () => {
  const allowed = new Set(["mcp.example.com", "app.example.com:8443"]);
  it.each([
    "http://localhost:5173",
    "http://127.0.0.1:1",
    "http://[::1]:9",
    "https://localhost",
    "https://mcp.example.com",
    "https://app.example.com:8443",
    "HTTPS://MCP.EXAMPLE.COM"
  ])("allows %s", (origin) => {
    expect(originMatches(origin, allowed)).toBe(true);
  });

  it.each([
    "null",
    "",
    "file:///etc/passwd",
    "chrome-extension://abc",
    "ws://localhost:1",
    "https://evil.example",
    "https://mcp.example.com.evil.example",
    "https://app.example.com",
    "https://mcp.example.com/path",
    "https://user@mcp.example.com",
    "https://mcp.example.com/",
    "not a url"
  ])("refuses %j", (origin) => {
    expect(originMatches(origin, allowed)).toBe(false);
  });
});

describe("admit", () => {
  it("admits a well-formed MCP request and passes the credential on", () => {
    const p = policy();
    const decision = admit(head(), p);
    expect(decision).toEqual({ kind: "mcp", route: "mcp", authInfo: AUTH_INFO });
    expect(p.authCalls).toBe(1);
  });

  it("answers 400 for a malformed target before anything else", () => {
    const decision = admit(head({ target: "http://evil/mcp", headers: { host: "evil" } }), policy());
    expect(decision).toMatchObject({ kind: "reply", route: "invalid", reply: { status: 400 } });
    expect(JSON.parse((decision as { reply: { body: string } }).reply.body)).toEqual({
      status: 400,
      title: "Malformed request target"
    });
  });

  it.each(["/mcpx", "/mcp/", "/mcp/../x", "//mcp", "/MCP", "/%6dcp", "/mcp%2f", "/%2fmcp", "/./mcp", "/api/mcp"])(
    "answers 404 for %s",
    (target) => {
      expect(status(head({ target }))).toBe(404);
    }
  );

  it("checks Host before Origin, Origin before path, path before method", () => {
    const p = policy();
    expect(status(head({ target: "/nope", method: "GET", headers: { host: "evil", origin: "null" } }), p)).toBe(403);
    expect(
      JSON.parse(
        (admit(head({ headers: { host: "evil", origin: "null" } }), p) as { reply: { body: string } }).reply.body
      )
    ).toMatchObject({ title: "Host not allowed" });
    expect(status(head({ target: "/nope", method: "GET", headers: { origin: "null" } }), p)).toBe(403);
    expect(status(head({ target: "/nope", method: "GET" }), p)).toBe(404);
    expect(p.authCalls).toBe(0);
  });

  it("refuses a missing Host and lower-cases the Host it checks", () => {
    const missing: RequestHead = { ...head(), header: () => undefined };
    expect(status(missing)).toBe(403);
    expect(status(head({ headers: { host: "127.0.0.1:3000".toUpperCase() } }))).toBe("mcp");
  });

  it("accepts an allowed Origin and refuses others with 403", () => {
    expect(status(head({ headers: { origin: "http://localhost:5173" } }))).toBe("mcp");
    const decision = admit(head({ headers: { origin: "https://evil.example" } }), policy());
    expect(decision).toMatchObject({ reply: { status: 403 } });
    expect(JSON.parse((decision as { reply: { body: string } }).reply.body).title).toBe("Origin not allowed");
  });

  it.each(["GET", "DELETE", "PUT", "OPTIONS", "HEAD", "PATCH"])(
    "answers 405 with Allow: POST for %s /mcp",
    (method) => {
      const decision = admit(head({ method }), policy());
      expect(decision).toMatchObject({ reply: { status: 405, headers: { allow: "POST" } } });
    }
  );

  it("answers 503 with Connection: close while draining", () => {
    const decision = admit(head(), policy({ isReady: () => false }));
    expect(decision).toMatchObject({
      reply: { status: 503, headers: { connection: "close", "retry-after": "1" } }
    });
  });

  it.each(["token", "access_token", "api_key", "apikey", "Authorization", "secret", "password", "session", "sig"])(
    "refuses the credential-like query parameter %s",
    (name) => {
      const p = policy();
      const decision = admit(head({ target: `/mcp?${name}=abc` }), p);
      expect(decision).toMatchObject({ reply: { status: 400 } });
      expect(JSON.parse((decision as { reply: { body: string } }).reply.body).title).toBe(
        "Credentials are not accepted in the URL"
      );
      expect(p.authCalls).toBe(0);
    }
  );

  it("ignores harmless query parameters", () => {
    expect(status(head({ target: "/mcp?debug=1&v=2" }))).toBe("mcp");
  });

  it("rate limits per client before authentication, with Retry-After", () => {
    let now = 0;
    const p = policy({ limiter: new ClientRateLimiter(2), now: () => now });
    expect(status(head(), p)).toBe("mcp");
    expect(status(head(), p)).toBe("mcp");
    const limited = admit(head(), p);
    expect(limited).toMatchObject({ reply: { status: 429, headers: { "retry-after": "30" } } });
    expect(p.authCalls).toBe(2);
    expect(status(head({ client: "10.0.0.2" }), p)).toBe("mcp");
    now = 30_000;
    expect(status(head(), p)).toBe("mcp");
  });

  it("answers 413 when Content-Length is over the limit, and accepts the limit itself", () => {
    expect(status(head({ headers: { "content-length": "100" } }))).toBe("mcp");
    const decision = admit(head({ headers: { "content-length": "101" } }), policy());
    expect(decision).toMatchObject({ reply: { status: 413, headers: { connection: "close" } } });
  });

  it("returns the authenticator's rejection unchanged", () => {
    const rejection = problem(401, "Unauthorized", { "www-authenticate": "Bearer" });
    const decision = admit(head(), policy({ authenticate: () => ({ ok: false, reply: rejection }) }));
    expect(decision).toEqual({ kind: "reply", route: "mcp", reply: rejection });
  });

  it("admits without a credential when the authenticator attaches none", () => {
    expect(admit(head(), policy({ authenticate: () => ({ ok: true }) }))).toEqual({
      kind: "mcp",
      route: "mcp",
      authInfo: undefined
    });
  });

  describe("health endpoints", () => {
    it.each(["GET", "HEAD"])("answers %s /healthz with 200 whatever the Host", (method) => {
      const decision = admit(head({ method, target: HEALTH_PATH, headers: { host: "10.1.2.3:3000" } }), policy());
      expect(decision).toMatchObject({ kind: "reply", route: "healthz", reply: { status: 200 } });
      expect(JSON.parse((decision as { reply: { body: string } }).reply.body)).toEqual({ status: "ok" });
    });

    it("answers /readyz with 200 when ready and 503 while draining", () => {
      const ready = admit(head({ method: "GET", target: READY_PATH }), policy());
      expect(ready).toMatchObject({ route: "readyz", reply: { status: 200, body: '{"status":"ready"}' } });
      const draining = admit(head({ method: "GET", target: "/readyz?x=1" }), policy({ isReady: () => false }));
      expect(draining).toMatchObject({ reply: { status: 503, body: '{"status":"draining"}' } });
    });

    it("answers 405 for other methods on health endpoints", () => {
      expect(admit(head({ method: "POST", target: HEALTH_PATH }), policy())).toMatchObject({
        reply: { status: 405, headers: { allow: "GET, HEAD" } }
      });
    });
  });

  fcTest.prop(
    [
      fc.oneof(
        fc.string(),
        fc.webPath(),
        fc.constantFrom("/mcp", "/mcp?", "/mcp?token=x", "/mcpx", "//mcp", "/mcp/../mcp", "*", "/healthz")
      ),
      fc.constantFrom("GET", "POST", "PUT", "DELETE", "OPTIONS", "HEAD", "", "post", "M\u0000"),
      fc.dictionary(
        fc.constantFrom("host", "origin", "content-length", "authorization", "x-vrm-token"),
        fc.oneof(fc.string(), fc.constantFrom(HOST, "null", "http://localhost:5173", "9".repeat(20)))
      )
    ],
    { numRuns: 500 }
  )(
    "never throws, never answers 5xx except while draining, and only reaches auth when fully admitted",
    (target, method, headers) => {
      const p = policy();
      const decision = admit(head({ target, method, headers }), p);
      if (decision.kind === "reply") {
        expect(decision.reply.status).toBeGreaterThanOrEqual(200);
        expect(decision.reply.status).toBeLessThan(500);
      } else {
        expect(target.split(/[?#]/)[0]).toBe(MCP_PATH);
        expect(method).toBe("POST");
        expect((headers.host ?? HOST).toLowerCase()).toBe(HOST);
      }
      expect(p.authCalls).toBe(decision.kind === "mcp" ? 1 : 0);
    }
  );
});

describe("responses and logging helpers", () => {
  it("builds problem documents with no-store and nosniff", () => {
    expect(problem(418, "Teapot", { "x-extra": "1" })).toEqual({
      status: 418,
      headers: {
        "content-type": "application/problem+json",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "x-extra": "1"
      },
      body: '{"status":418,"title":"Teapot"}'
    });
  });

  it("drops the body for HEAD", async () => {
    const reply = problem(404, "Not found");
    expect(await toResponse(reply, "GET").text()).toBe(reply.body);
    expect(await toResponse(reply, "HEAD").text()).toBe("");
    expect(toResponse(reply, "HEAD").headers.get("content-type")).toBe("application/problem+json");
  });

  it("only passes authInfo when there is one", () => {
    expect(handlerOptions(undefined)).toEqual({});
    expect(handlerOptions(AUTH_INFO)).toEqual({ authInfo: AUTH_INFO });
  });

  it.each([
    ["tools/call", "tools/call"],
    ["vrm_get_user_me", "vrm_get_user_me"],
    ["a".repeat(64), "a".repeat(64)],
    ["a".repeat(65), undefined],
    ["1tools", undefined],
    ["tools call", undefined],
    ["x\ny", undefined],
    [undefined, undefined]
  ])("safeLabel(%j) is %j", (value, expected) => {
    expect(safeLabel(value)).toBe(expected);
  });

  it("access records carry no headers, query, or credentials", () => {
    const record = accessRecord(
      head({
        target: "/mcp?token=secret-in-url",
        headers: {
          authorization: "Bearer secret-bearer",
          "x-vrm-token": "secret-vrm",
          "mcp-method": "tools/call",
          "mcp-name": "vrm_get_user_me"
        }
      }),
      "mcp",
      200,
      12
    );
    expect(record).toEqual({
      method: "POST",
      route: "mcp",
      status: 200,
      durationMs: 12,
      client: "10.0.0.1",
      mcpMethod: "tools/call",
      mcpName: "vrm_get_user_me"
    });
    expect(JSON.stringify(record)).not.toMatch(/secret/);
    expect(accessRecord(head({ method: "M E" }), "other", 404, 0).method).toBe("other");
  });
});
