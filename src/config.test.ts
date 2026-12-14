import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ConfigError,
  DEFAULTS,
  getConfig,
  hostOfEntry,
  isLoopbackHost,
  parseConfig,
  perRequestLeavesLoopback,
  publicAllowedHosts,
  redactConfig,
  unauthenticatedExposure
} from "./config.js";

const LONG_SECRET = "s".repeat(32);

describe("parseConfig defaults", () => {
  it("boots with an empty environment (no token needed to list tools)", () => {
    const { config, warnings } = parseConfig({});
    expect(warnings).toEqual([]);
    expect(config).toEqual({
      token: undefined,
      tokenKind: "Token",
      demo: false,
      timeoutMs: 30_000,
      cache: true,
      toolsets: ["core", "composites"],
      tools: undefined,
      readOnly: true,
      allowedSites: undefined,
      locationPrecision: "none",
      exposePii: false,
      logLevel: "info",
      maxOutputBytes: 100_000,
      transport: "stdio",
      http: {
        host: "127.0.0.1",
        port: 3000,
        allowedHosts: [],
        authToken: undefined,
        credentialMode: "operator",
        behindTls: false,
        maxBodyBytes: 1_048_576,
        rateLimitPerMinute: 300,
        drainTimeoutMs: 10_000,
        allowUnauthenticated: false
      },
      write: { enabled: false, sites: [], approval: "elicitation", maxPerHour: 20, auditLog: undefined }
    });
  });

  it("treats blank values as unset and trims values", () => {
    const { config } = parseConfig({ VRM_TOKEN: "  abc  ", VRM_TIMEOUT_MS: "   ", LOG_LEVEL: " DEBUG " });
    expect(config.token).toBe("abc");
    expect(config.timeoutMs).toBe(DEFAULTS.timeoutMs);
    expect(config.logLevel).toBe("debug");
  });
});

describe("parseConfig values", () => {
  it("parses every variable", () => {
    const { config } = parseConfig({
      VRM_TOKEN: "tok",
      VRM_TOKEN_KIND: "token",
      VRM_TIMEOUT_MS: "5000",
      VRM_CACHE: "off",
      VRM_TOOLSETS: "core, stats ,alarms",
      VRM_READ_ONLY: "yes",
      VRM_ALLOWED_SITES: "123, 456,123",
      VRM_LOCATION_PRECISION: "City",
      VRM_EXPOSE_PII: "TRUE",
      LOG_LEVEL: "warn",
      VRM_MAX_OUTPUT_BYTES: "2048",
      MCP_TRANSPORT: "http",
      MCP_HTTP_HOST: "localhost",
      MCP_HTTP_PORT: "8080",
      MCP_HTTP_ALLOWED_HOSTS: "Example.COM:8080, localhost",
      MCP_HTTP_AUTH_TOKEN: LONG_SECRET
    });
    expect(config).toMatchObject({
      token: "tok",
      tokenKind: "Token",
      timeoutMs: 5000,
      cache: false,
      toolsets: ["core", "stats", "alarms"],
      readOnly: true,
      allowedSites: [123, 456],
      locationPrecision: "city",
      exposePii: true,
      logLevel: "warn",
      maxOutputBytes: 2048,
      transport: "http",
      http: { host: "localhost", port: 8080, allowedHosts: ["example.com:8080", "localhost"], authToken: LONG_SECRET }
    });
  });

  it("orders toolsets canonically and expands all without opt-in toolsets", () => {
    expect(parseConfig({ VRM_TOOLSETS: "stats,core" }).config.toolsets).toEqual(["core", "stats"]);
    expect(parseConfig({ VRM_TOOLSETS: "all" }).config.toolsets).toEqual([
      "core",
      "composites",
      "stats",
      "alarms",
      "diagnostics",
      "dess",
      "reports",
      "fleet"
    ]);
    expect(parseConfig({ VRM_TOOLSETS: "all,widgets" }).config.toolsets).toContain("widgets");
  });

  it("dedupes VRM_TOOLS and keeps order", () => {
    expect(parseConfig({ VRM_TOOLS: "b_tool,a_tool,b_tool" }).config.tools).toEqual(["b_tool", "a_tool"]);
  });

  it.each([
    ["1", true],
    ["on", true],
    ["0", false],
    ["no", false],
    ["FALSE", false]
  ])("parses boolean word %s", (word, expected) => {
    expect(parseConfig({ VRM_DEMO: word }).config.demo).toBe(expected);
  });

  it("accepts the range bounds exactly", () => {
    expect(parseConfig({ VRM_TIMEOUT_MS: "1000" }).config.timeoutMs).toBe(1000);
    expect(parseConfig({ VRM_TIMEOUT_MS: "120000" }).config.timeoutMs).toBe(120_000);
    expect(parseConfig({ MCP_HTTP_PORT: "1" }).config.http.port).toBe(1);
    expect(parseConfig({ MCP_HTTP_PORT: "65535" }).config.http.port).toBe(65_535);
  });

  it("drops the token in demo mode and warns", () => {
    const { config, warnings } = parseConfig({ VRM_DEMO: "1", VRM_TOKEN: "real-token" });
    expect(config.token).toBeUndefined();
    expect(config.demo).toBe(true);
    expect(warnings).toEqual(["VRM_DEMO is on, so VRM_TOKEN is ignored and the public VRM demo account is used."]);
  });
});

describe("parseConfig warnings", () => {
  it("warns that Bearer tokens are deprecated", () => {
    const { config, warnings } = parseConfig({ VRM_TOKEN_KIND: "Bearer" });
    expect(config.tokenKind).toBe("Bearer");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/Bearer is deprecated by Victron since 2026-06-01/);
  });

  it("stays read-only even when VRM_READ_ONLY=false (fail closed) and says so", () => {
    const { config, warnings } = parseConfig({ VRM_READ_ONLY: "false" });
    expect(config.readOnly).toBe(true);
    expect(warnings).toEqual([
      "VRM_READ_ONLY=false has no effect: the write tools are enabled with VRM_WRITE=1 and VRM_WRITE_SITES (ADR-012)."
    ]);
  });

  it("warns when VRM_TOOLS overrides a non-default VRM_TOOLSETS", () => {
    expect(parseConfig({ VRM_TOOLS: "x", VRM_TOOLSETS: "stats" }).warnings).toEqual([
      "VRM_TOOLS is set, so VRM_TOOLSETS is ignored."
    ]);
    expect(parseConfig({ VRM_TOOLS: "x" }).warnings).toEqual([]);
  });
});

describe("parseConfig errors", () => {
  const fails = (env: Record<string, string>, message: string) => {
    expect(() => parseConfig(env)).toThrow(ConfigError);
    expect(() => parseConfig(env)).toThrow(message);
  };

  it.each([
    [{ VRM_TIMEOUT_MS: "abc" }, "VRM_TIMEOUT_MS must be an integer from 1000 to 120000"],
    [{ VRM_TIMEOUT_MS: "999" }, "VRM_TIMEOUT_MS must be an integer from 1000 to 120000"],
    [{ VRM_TIMEOUT_MS: "120001" }, "VRM_TIMEOUT_MS must be an integer from 1000 to 120000"],
    [{ VRM_TIMEOUT_MS: "1e4" }, "VRM_TIMEOUT_MS must be an integer"],
    [{ VRM_TIMEOUT_MS: "-5" }, "VRM_TIMEOUT_MS must be an integer"],
    [{ MCP_HTTP_PORT: "0" }, "MCP_HTTP_PORT must be an integer from 1 to 65535"],
    [{ MCP_HTTP_PORT: "65536" }, "MCP_HTTP_PORT must be an integer from 1 to 65535"],
    [{ VRM_MAX_OUTPUT_BYTES: "10" }, "VRM_MAX_OUTPUT_BYTES must be an integer from 1024 to 1000000"],
    [{ VRM_CACHE: "maybe" }, "VRM_CACHE must be one of 1|true|yes|on|0|false|no|off"],
    [{ VRM_TOKEN_KIND: "Basic" }, "VRM_TOKEN_KIND must be one of Token|Bearer"],
    [{ LOG_LEVEL: "trace" }, "LOG_LEVEL must be one of debug|info|warn|error|silent"],
    [{ VRM_LOCATION_PRECISION: "street" }, "VRM_LOCATION_PRECISION must be one of none|city|exact"],
    [{ MCP_TRANSPORT: "sse" }, "MCP_TRANSPORT must be one of stdio|http"],
    [{ VRM_TOOLSETS: "core,bogus" }, "VRM_TOOLSETS has unknown toolset(s) bogus"],
    [{ VRM_TOOLS: "ok_name,bad name!" }, "VRM_TOOLS has invalid tool name(s) bad name!"],
    [{ VRM_ALLOWED_SITES: "12,abc" }, "VRM_ALLOWED_SITES must be a comma-separated list of positive site ids"],
    [{ VRM_ALLOWED_SITES: "0" }, "VRM_ALLOWED_SITES must be a comma-separated list"],
    [{ VRM_ALLOWED_SITES: "1/../2" }, "VRM_ALLOWED_SITES must be a comma-separated list"],
    [{ VRM_TOKEN: "abc def" }, "VRM_TOKEN must not contain whitespace"],
    [{ VRM_TOKEN: 'abc"def0123' }, 'VRM_TOKEN must not contain whitespace, " or \\'],
    [{ VRM_TOKEN: "abc\\def0123" }, 'VRM_TOKEN must not contain whitespace, " or \\'],
    [{ MCP_HTTP_AUTH_TOKEN: `${"a".repeat(40)}"` }, "MCP_HTTP_AUTH_TOKEN must not contain whitespace"],
    [{ MCP_HTTP_AUTH_TOKEN: "short" }, "MCP_HTTP_AUTH_TOKEN must be at least 32 characters"],
    [{ MCP_HTTP_CREDENTIAL_MODE: "header" }, "MCP_HTTP_CREDENTIAL_MODE must be one of operator|per-request"],
    [{ MCP_HTTP_BEHIND_TLS: "maybe" }, "MCP_HTTP_BEHIND_TLS must be one of"],
    [{ MCP_HTTP_MAX_BODY_BYTES: "1023" }, "MCP_HTTP_MAX_BODY_BYTES must be an integer from 1024 to 4194304"],
    [{ MCP_HTTP_MAX_BODY_BYTES: "4194305" }, "MCP_HTTP_MAX_BODY_BYTES must be an integer from 1024 to 4194304"],
    [{ MCP_HTTP_RATE_LIMIT: "0" }, "MCP_HTTP_RATE_LIMIT must be an integer from 1 to 100000"],
    [{ MCP_HTTP_RATE_LIMIT: "100001" }, "MCP_HTTP_RATE_LIMIT must be an integer from 1 to 100000"],
    [{ MCP_HTTP_DRAIN_TIMEOUT_MS: "120001" }, "MCP_HTTP_DRAIN_TIMEOUT_MS must be an integer from 0 to 120000"]
  ])("rejects %j", (env, message) => {
    fails(env, message);
  });

  it("reports every invalid variable on one line", () => {
    try {
      parseConfig({ VRM_TIMEOUT_MS: "x", VRM_CACHE: "x" });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as Error).message).toBe(
        "Invalid configuration: VRM_TIMEOUT_MS must be an integer from 1000 to 120000; VRM_CACHE must be one of 1|true|yes|on|0|false|no|off"
      );
    }
  });

  it.each(["12x", "x12", "1 2"])("rejects the site id %s", (site) => {
    expect(() => parseConfig({ VRM_ALLOWED_SITES: site })).toThrow("VRM_ALLOWED_SITES must be");
  });

  it("refuses an HTTP transport on a non-loopback host without an auth token", () => {
    fails(
      { MCP_TRANSPORT: "http", MCP_HTTP_HOST: "0.0.0.0" },
      "MCP_HTTP_AUTH_TOKEN is required when MCP_HTTP_HOST (0.0.0.0) is not a loopback address"
    );
    expect(
      parseConfig({ MCP_TRANSPORT: "http", MCP_HTTP_HOST: "0.0.0.0", MCP_HTTP_AUTH_TOKEN: LONG_SECRET }).config
        .transport
    ).toBe("http");
    expect(parseConfig({ MCP_HTTP_HOST: "0.0.0.0" }).config.http.host).toBe("0.0.0.0");
  });

  it("accepts an auth token of exactly 32 characters and refuses 31", () => {
    expect(parseConfig({ MCP_HTTP_AUTH_TOKEN: "a".repeat(32) }).config.http.authToken).toBe("a".repeat(32));
    fails({ MCP_HTTP_AUTH_TOKEN: "a".repeat(31) }, "MCP_HTTP_AUTH_TOKEN must be at least 32 characters");
  });

  it("rejects a whitespace auth token", () => {
    fails(
      { MCP_HTTP_AUTH_TOKEN: `${"a".repeat(20)} ${"b".repeat(20)}` },
      "MCP_HTTP_AUTH_TOKEN must not contain whitespace"
    );
  });
});

describe("HTTP transport settings", () => {
  const PER_REQUEST = { MCP_TRANSPORT: "http", MCP_HTTP_CREDENTIAL_MODE: "per-request" };

  it("parses every HTTP hardening variable", () => {
    const { config } = parseConfig({
      MCP_HTTP_CREDENTIAL_MODE: "Per-Request",
      MCP_HTTP_BEHIND_TLS: "1",
      MCP_HTTP_MAX_BODY_BYTES: "1024",
      MCP_HTTP_RATE_LIMIT: "1",
      MCP_HTTP_DRAIN_TIMEOUT_MS: "0"
    });
    expect(config.http).toMatchObject({
      credentialMode: "per-request",
      behindTls: true,
      maxBodyBytes: 1024,
      rateLimitPerMinute: 1,
      drainTimeoutMs: 0
    });
    expect(parseConfig({ MCP_HTTP_MAX_BODY_BYTES: "4194304" }).config.http.maxBodyBytes).toBe(4_194_304);
    expect(parseConfig({ MCP_HTTP_RATE_LIMIT: "100000" }).config.http.rateLimitPerMinute).toBe(100_000);
    expect(parseConfig({ MCP_HTTP_DRAIN_TIMEOUT_MS: "120000" }).config.http.drainTimeoutMs).toBe(120_000);
  });

  describe("operator token behind a public host name (regression: release review WS1 F2)", () => {
    const BEHIND_PROXY = {
      MCP_TRANSPORT: "http",
      VRM_TOKEN: "abcdef0123456789",
      MCP_HTTP_ALLOWED_HOSTS: "mcp.example.com"
    };

    it("refuses a loopback bind with a public allowed host and no auth token", () => {
      expect(() => parseConfig(BEHIND_PROXY)).toThrow(
        "Invalid configuration: MCP_HTTP_ALLOWED_HOSTS (mcp.example.com) makes this server reachable beyond loopback, and without MCP_HTTP_AUTH_TOKEN every caller gets the operator's VRM_TOKEN: set MCP_HTTP_AUTH_TOKEN, or MCP_HTTP_ALLOW_UNAUTHENTICATED=1 to accept the exposure"
      );
      expect(() =>
        parseConfig({ ...BEHIND_PROXY, MCP_HTTP_ALLOWED_HOSTS: "localhost:3000,MCP.example.com:443" })
      ).toThrow(/\(mcp\.example\.com:443\)/);
    });

    it("starts with an auth token, in per-request mode, with loopback-only hosts, or over stdio", () => {
      expect(parseConfig({ ...BEHIND_PROXY, MCP_HTTP_AUTH_TOKEN: LONG_SECRET }).warnings).toEqual([]);
      expect(() =>
        parseConfig({
          ...BEHIND_PROXY,
          VRM_TOKEN: "",
          MCP_HTTP_CREDENTIAL_MODE: "per-request",
          MCP_HTTP_BEHIND_TLS: "1"
        })
      ).not.toThrow();
      expect(() =>
        parseConfig({ ...BEHIND_PROXY, MCP_HTTP_ALLOWED_HOSTS: "localhost:3000,127.0.0.1,[::1]:3000,::1" })
      ).not.toThrow();
      expect(() => parseConfig({ ...BEHIND_PROXY, MCP_TRANSPORT: "stdio" })).not.toThrow();
    });

    it("starts with a loud warning when MCP_HTTP_ALLOW_UNAUTHENTICATED=1", () => {
      const { config, warnings } = parseConfig({ ...BEHIND_PROXY, MCP_HTTP_ALLOW_UNAUTHENTICATED: "1" });
      expect(config.http.allowUnauthenticated).toBe(true);
      expect(warnings).toEqual([
        "WARNING: MCP_HTTP_ALLOWED_HOSTS (mcp.example.com) makes this server reachable beyond loopback, and without MCP_HTTP_AUTH_TOKEN every caller gets the operator's VRM_TOKEN. MCP_HTTP_ALLOW_UNAUTHENTICATED=1 accepts that; anyone who reaches the proxy can read this VRM account."
      ]);
    });
  });

  it.each([
    ["mcp.example.com", "mcp.example.com"],
    ["mcp.example.com:443", "mcp.example.com"],
    ["[::1]:3000", "[::1]"],
    ["[::1]", "[::1]"],
    ["::1", "::1"],
    ["127.0.0.1:80", "127.0.0.1"]
  ])("hostOfEntry(%s) is %s", (entry, host) => {
    expect(hostOfEntry(entry)).toBe(host);
  });

  it("unauthenticatedExposure defaults the credential mode to operator", () => {
    expect(unauthenticatedExposure({ authToken: undefined, allowedHosts: ["a.example", "localhost"] })).toEqual([
      "a.example"
    ]);
    expect(unauthenticatedExposure({ authToken: "x", allowedHosts: ["a.example"] })).toEqual([]);
    expect(
      unauthenticatedExposure({ credentialMode: "per-request", authToken: undefined, allowedHosts: ["a.example"] })
    ).toEqual([]);
  });

  it("allows per-request credentials on loopback without a VRM token", () => {
    const { config, warnings } = parseConfig(PER_REQUEST);
    expect(config.http.credentialMode).toBe("per-request");
    expect(warnings).toEqual([]);
  });

  it("refuses per-request credentials off loopback unless behind TLS", () => {
    const remote = { ...PER_REQUEST, MCP_HTTP_HOST: "0.0.0.0", MCP_HTTP_AUTH_TOKEN: LONG_SECRET };
    expect(() => parseConfig(remote)).toThrow(
      "MCP_HTTP_CREDENTIAL_MODE=per-request sends VRM tokens over the network: with a non-loopback MCP_HTTP_HOST or MCP_HTTP_ALLOWED_HOSTS entry, set MCP_HTTP_BEHIND_TLS=1 behind a TLS-terminating proxy"
    );
    expect(parseConfig({ ...remote, MCP_HTTP_BEHIND_TLS: "1" }).config.http.behindTls).toBe(true);
  });

  // Release review 2, WS1 C3 (probe p3): a loopback bind behind a proxy that serves a public host
  // accepted X-VRM-Token over plain HTTP with no warning.
  it("refuses per-request credentials on loopback served under a public host unless behind TLS", () => {
    const proxied = { ...PER_REQUEST, MCP_HTTP_ALLOWED_HOSTS: "localhost:3000,vrm.example.com" };
    expect(() => parseConfig(proxied)).toThrow(/per-request sends VRM tokens over the network/);
    expect(parseConfig({ ...proxied, MCP_HTTP_BEHIND_TLS: "1" }).config.http.allowedHosts).toEqual([
      "localhost:3000",
      "vrm.example.com"
    ]);
    // Loopback names in the list do not leave the machine.
    const local = parseConfig({ ...PER_REQUEST, MCP_HTTP_ALLOWED_HOSTS: "localhost:3000,127.0.0.2,[::1]:3000" });
    expect(local.config.http.behindTls).toBe(false);
  });

  it("perRequestLeavesLoopback looks at the bind address and every allowed host", () => {
    expect(perRequestLeavesLoopback("127.0.0.1", [])).toBe(false);
    expect(perRequestLeavesLoopback("127.0.0.1", ["localhost", "[::1]:80"])).toBe(false);
    expect(perRequestLeavesLoopback("127.0.0.1", ["localhost", "vrm.example.com:443"])).toBe(true);
    expect(perRequestLeavesLoopback("0.0.0.0", [])).toBe(true);
    expect(publicAllowedHosts(["localhost:1", "a.example", "[2001:db8::1]:8080"])).toEqual([
      "a.example",
      "[2001:db8::1]:8080"
    ]);
  });

  it("refuses per-request credentials with demo mode and warns that VRM_TOKEN is unused", () => {
    expect(() => parseConfig({ ...PER_REQUEST, VRM_DEMO: "1" })).toThrow(
      "MCP_HTTP_CREDENTIAL_MODE=per-request cannot be combined with VRM_DEMO"
    );
    expect(parseConfig({ ...PER_REQUEST, VRM_TOKEN: "tok" }).warnings).toEqual([
      "MCP_HTTP_CREDENTIAL_MODE=per-request: VRM_TOKEN is not used for HTTP requests."
    ]);
  });

  it("ignores the credential mode on stdio", () => {
    const stdio = { MCP_HTTP_CREDENTIAL_MODE: "per-request", MCP_HTTP_HOST: "0.0.0.0", VRM_DEMO: "1", VRM_TOKEN: "t" };
    expect(parseConfig(stdio).warnings).not.toContain(
      "MCP_HTTP_CREDENTIAL_MODE=per-request: VRM_TOKEN is not used for HTTP requests."
    );
  });

  it("does not warn about VRM_TOKEN in operator mode", () => {
    expect(parseConfig({ MCP_TRANSPORT: "http", VRM_TOKEN: "tok" }).warnings).toEqual([]);
  });
});

describe("isLoopbackHost", () => {
  it.each(["127.0.0.1", "127.1.2.3", "localhost", "LOCALHOST", "::1", "[::1]"])("%s is loopback", (host) => {
    expect(isLoopbackHost(host)).toBe(true);
  });
  it.each([
    "0.0.0.0",
    "192.168.1.2",
    "example.com",
    "127.0.0.1.evil.com",
    "::",
    "1270.0.0.1",
    "x127.0.0.1",
    "[::1",
    "::1]",
    "127.0.0.1234",
    "127.0.1",
    "127.0.0.1.1"
  ])("%s is not loopback", (host) => {
    expect(isLoopbackHost(host)).toBe(false);
  });
});

describe("redactConfig", () => {
  it("never prints secrets", () => {
    const { config } = parseConfig({ VRM_TOKEN: "secret-token-value", MCP_HTTP_AUTH_TOKEN: LONG_SECRET });
    const dump = JSON.stringify(redactConfig(config));
    expect(dump).not.toContain("secret-token-value");
    expect(dump).not.toContain(LONG_SECRET);
    expect(redactConfig(config)).toMatchObject({ token: "<redacted>", http: { authToken: "<redacted>" } });
  });

  it("marks unset secrets as unset", () => {
    expect(redactConfig(parseConfig({}).config)).toMatchObject({ token: "<unset>", http: { authToken: "<unset>" } });
  });
});

describe("getConfig", () => {
  it("parses an injected env record", () => {
    expect(getConfig({ VRM_TOKEN: "x" }).config.token).toBe("x");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("defaults to process.env", () => {
    vi.stubEnv("VRM_TOKEN", "from-process-env");
    vi.stubEnv("VRM_TIMEOUT_MS", "4321");
    expect(getConfig().config).toMatchObject({ token: "from-process-env", timeoutMs: 4321 });
  });
});

describe("write tier (ADR-012)", () => {
  const ON = { VRM_WRITE: "1", VRM_WRITE_SITES: "12, 34,12" };

  it("is off by default and stays read-only", () => {
    const { config } = parseConfig({});
    expect(config.readOnly).toBe(true);
    expect(config.write.enabled).toBe(false);
    expect(config.toolsets).not.toContain("write");
  });

  it("turns on only with VRM_WRITE and VRM_WRITE_SITES, adding the write toolset", () => {
    const { config, warnings } = parseConfig(ON);
    expect(warnings).toEqual([]);
    expect(config.readOnly).toBe(false);
    expect(config.toolsets).toEqual(["core", "composites", "write"]);
    expect(config.write).toEqual({
      enabled: true,
      sites: [12, 34],
      approval: "elicitation",
      maxPerHour: 20,
      auditLog: undefined
    });
  });

  it("does not add the write toolset twice and keeps an explicit VRM_TOOLS allowlist", () => {
    expect(parseConfig({ ...ON, VRM_TOOLSETS: "write,stats" }).config.toolsets).toEqual(["stats", "write"]);
    expect(parseConfig({ ...ON, VRM_TOOLS: "vrm_set_favorite" }).config.tools).toEqual(["vrm_set_favorite"]);
  });

  it("parses approval, hourly cap and audit file", () => {
    const { config } = parseConfig({
      ...ON,
      VRM_WRITE_APPROVAL: "HOST",
      VRM_WRITE_MAX_PER_HOUR: "5",
      VRM_AUDIT_LOG: " /tmp/audit.log "
    });
    expect(config.write).toMatchObject({ approval: "host", maxPerHour: 5, auditLog: "/tmp/audit.log" });
  });

  it("warns that host approval is weaker", () => {
    expect(parseConfig({ ...ON, VRM_WRITE_APPROVAL: "host" }).warnings).toEqual([
      "VRM_WRITE_APPROVAL=host: writes rely on the MCP host's own tool-call prompt instead of a server-side approval request; this is weaker (ADR-012)."
    ]);
  });

  it.each([
    [{ VRM_WRITE: "1" }, "VRM_WRITE=1 needs VRM_WRITE_SITES: the comma-separated site ids this server may change"],
    [
      { VRM_WRITE: "1", VRM_ALLOWED_SITES: "12" },
      "VRM_WRITE=1 needs VRM_WRITE_SITES: the comma-separated site ids this server may change"
    ],
    [{ ...ON, VRM_WRITE_SITES: "*" }, "VRM_WRITE_SITES must be a comma-separated list of positive site ids"],
    [{ ...ON, VRM_WRITE_SITES: "0" }, "VRM_WRITE_SITES must be a comma-separated list of positive site ids"],
    [{ ...ON, VRM_ALLOWED_SITES: "12,99" }, "VRM_WRITE_SITES must be a subset of VRM_ALLOWED_SITES; not allowed: 34"],
    [{ ...ON, VRM_DEMO: "1" }, "VRM_WRITE cannot be combined with VRM_DEMO: the demo account is never written to"],
    [
      { ...ON, MCP_TRANSPORT: "http", MCP_HTTP_CREDENTIAL_MODE: "per-request" },
      "VRM_WRITE cannot be combined with MCP_HTTP_CREDENTIAL_MODE=per-request"
    ],
    [{ ...ON, VRM_READ_ONLY: " yes " }, "VRM_READ_ONLY=true contradicts VRM_WRITE=1; remove one of them"],
    [{ ...ON, VRM_WRITE_MAX_PER_HOUR: "0" }, "VRM_WRITE_MAX_PER_HOUR must be an integer from 1 to 1000"],
    [{ ...ON, VRM_WRITE_MAX_PER_HOUR: "1001" }, "VRM_WRITE_MAX_PER_HOUR must be an integer from 1 to 1000"],
    [{ ...ON, VRM_WRITE_APPROVAL: "model" }, "VRM_WRITE_APPROVAL must be one of elicitation|host"],
    [{ VRM_WRITE: "maybe" }, "VRM_WRITE must be one of"]
  ])("refuses to start: %j", (env, message) => {
    expect(() => parseConfig(env)).toThrow(ConfigError);
    expect(() => parseConfig(env)).toThrow(message);
  });

  it("accepts write sites inside the allowlist and per-request mode without writes", () => {
    expect(parseConfig({ ...ON, VRM_ALLOWED_SITES: "34,12,7" }).config.write.sites).toEqual([12, 34]);
    expect(parseConfig({ ...ON, VRM_READ_ONLY: "false" }).config.readOnly).toBe(false);
    expect(parseConfig({ ...ON, MCP_TRANSPORT: "http" }).config.write.enabled).toBe(true);
    expect(parseConfig({ ...ON, MCP_HTTP_CREDENTIAL_MODE: "per-request" }).config.write.enabled).toBe(true);
  });

  it("warns about write settings that have no effect while VRM_WRITE is off, and ignores them", () => {
    const { config, warnings } = parseConfig({
      VRM_WRITE_SITES: "12",
      VRM_WRITE_APPROVAL: "host",
      VRM_AUDIT_LOG: "/tmp/a",
      VRM_TOOLSETS: "write"
    });
    expect(warnings).toEqual([
      "VRM_WRITE_SITES, VRM_WRITE_APPROVAL, VRM_AUDIT_LOG has no effect without VRM_WRITE=1.",
      "VRM_TOOLSETS names write, but VRM_WRITE is off, so no write tool is listed."
    ]);
    expect(config.readOnly).toBe(true);
    expect(config.write).toEqual({
      enabled: false,
      sites: [],
      approval: "host",
      maxPerHour: 20,
      auditLog: undefined
    });
    expect(parseConfig({ VRM_WRITE: "0", VRM_WRITE_SITES: "12" }).warnings).toEqual([
      "VRM_WRITE_SITES has no effect without VRM_WRITE=1."
    ]);
    expect(parseConfig({ VRM_WRITE_APPROVAL: "elicitation" }).warnings).toEqual([]);
  });
});
