import { describe, expect, it } from "vitest";
import { ConfigError } from "../config.js";
import { parseWorkerConfig, stringBindings } from "./config.js";

const BASE = { MCP_PUBLIC_HOSTNAME: "vrm-mcp.example.workers.dev" };

describe("parseWorkerConfig", () => {
  it("reads the public hostname and always allows its own https origin", () => {
    const parsed = parseWorkerConfig({ ...BASE, VRM_TOOLSETS: "core,stats", MCP_HTTP_RATE_LIMIT: "60" });
    expect(parsed.hostname).toBe("vrm-mcp.example.workers.dev");
    expect([...parsed.allowedOrigins]).toEqual(["https://vrm-mcp.example.workers.dev"]);
    expect(parsed.config.toolsets).toEqual(["core", "stats"]);
    expect(parsed.config.http.rateLimitPerMinute).toBe(60);
    expect(parsed.config.token).toBeUndefined();
  });

  it("normalises the hostname and adds extra origins in lower case", () => {
    const parsed = parseWorkerConfig({
      MCP_PUBLIC_HOSTNAME: "  VRM.Example.COM ",
      MCP_ALLOWED_ORIGINS: "https://Claude.AI, https://app.example.com:8443 ,"
    });
    expect(parsed.hostname).toBe("vrm.example.com");
    expect([...parsed.allowedOrigins]).toEqual([
      "https://vrm.example.com",
      "https://claude.ai",
      "https://app.example.com:8443"
    ]);
  });

  it.each([
    [{}, "MCP_PUBLIC_HOSTNAME must be a DNS hostname without scheme or port"],
    [{ MCP_PUBLIC_HOSTNAME: "https://vrm.example.com" }, "MCP_PUBLIC_HOSTNAME must be a DNS hostname"],
    [{ MCP_PUBLIC_HOSTNAME: "vrm.example.com:443" }, "MCP_PUBLIC_HOSTNAME must be a DNS hostname"],
    [{ MCP_PUBLIC_HOSTNAME: "localhost" }, "MCP_PUBLIC_HOSTNAME must be a DNS hostname"],
    [{ MCP_PUBLIC_HOSTNAME: "-bad.example.com" }, "MCP_PUBLIC_HOSTNAME must be a DNS hostname"],
    [{ MCP_PUBLIC_HOSTNAME: `${"a".repeat(64)}.example.com` }, "MCP_PUBLIC_HOSTNAME must be a DNS hostname"],
    [
      { ...BASE, MCP_ALLOWED_ORIGINS: "http://claude.ai" },
      "MCP_ALLOWED_ORIGINS has invalid https origin(s) http://claude.ai"
    ],
    [
      { ...BASE, MCP_ALLOWED_ORIGINS: "https://claude.ai/" },
      "MCP_ALLOWED_ORIGINS has invalid https origin(s) https://claude.ai/"
    ],
    [{ ...BASE, MCP_ALLOWED_ORIGINS: "*" }, "MCP_ALLOWED_ORIGINS has invalid https origin(s) *"],
    [{ ...BASE, VRM_TOKEN: "operator" }, "VRM_TOKEN must not be set on the hosted Worker"],
    [{ ...BASE, VRM_DEMO: "1" }, "VRM_DEMO must not be set on the hosted Worker"],
    [
      { ...BASE, MCP_HTTP_AUTH_TOKEN: "x".repeat(40), MCP_HTTP_CREDENTIAL_MODE: "operator" },
      "MCP_HTTP_AUTH_TOKEN, MCP_HTTP_CREDENTIAL_MODE must not be set on the hosted Worker (callers send their own VRM token, and it never writes)"
    ],
    [{ ...BASE, VRM_TOOLSETS: "bogus" }, "VRM_TOOLSETS has unknown toolset(s) bogus"]
  ])("refuses %j", (env, message) => {
    expect(() => parseWorkerConfig(env)).toThrow(ConfigError);
    expect(() => parseWorkerConfig(env)).toThrow(message);
  });

  it("reports every problem on one line", () => {
    expect(() => parseWorkerConfig({ VRM_TOKEN: "x", MCP_ALLOWED_ORIGINS: "nope" })).toThrow(
      /^Invalid configuration: VRM_TOKEN must not be set .*; MCP_PUBLIC_HOSTNAME must be .*; MCP_ALLOWED_ORIGINS has invalid https origin\(s\) nope$/
    );
  });

  it("treats blank forbidden variables as unset", () => {
    expect(parseWorkerConfig({ ...BASE, VRM_TOKEN: "  ", VRM_DEMO: "" }).hostname).toBe(BASE.MCP_PUBLIC_HOSTNAME);
  });
});

describe("stringBindings", () => {
  it("drops non-string bindings such as KV namespaces", () => {
    expect(stringBindings({ A: "1", KV: { get: () => null }, N: 3, U: undefined })).toEqual({ A: "1" });
  });
});
