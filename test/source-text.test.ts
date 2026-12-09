/**
 * Checks that read src/config.ts as text and compare it with the running code: the env-schema
 * extractor and the configuration page generator, applied to the real schema. Their logic is
 * unit-tested on synthetic input in test/scripts/; this file pins them to the real source.
 *
 * Kept in its own file so vitest.mutation.config.ts can leave it out: under Stryker the sandbox's
 * src/config.ts is the instrumented copy, which is no longer the source text these checks parse.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SCOPE, generateConfiguration } from "../scripts/config-doc.js";
import { extractEnvSchema } from "../scripts/lib/env-schema.js";
import { parseConfig } from "../src/config.js";

const ROOT = join(import.meta.dirname, "..");

describe("src/config.ts read as text", () => {
  it("yields the real schema, with defaults that parseConfig agrees with", () => {
    const text = readFileSync(join(ROOT, "src/config.ts"), "utf8");
    const variables = extractEnvSchema(text, "src/config.ts", SCOPE);
    const byName = Object.fromEntries(variables.map((variable) => [variable.name, variable]));
    const { config } = parseConfig({});
    expect(variables.length).toBe(24);
    expect(byName.VRM_TOKEN?.kind).toBe("secret");
    expect(byName.VRM_DEMO).toEqual({ name: "VRM_DEMO", kind: "flag", defaultValue: config.demo });
    expect(byName.VRM_CACHE?.defaultValue).toBe(config.cache);
    expect(byName.VRM_EXPOSE_PII?.defaultValue).toBe(config.exposePii);
    expect(byName.VRM_TIMEOUT_MS?.defaultValue).toBe(config.timeoutMs);
    expect(byName.VRM_MAX_OUTPUT_BYTES?.defaultValue).toBe(config.maxOutputBytes);
    expect(byName.MCP_HTTP_PORT?.defaultValue).toBe(config.http.port);
    expect(byName.VRM_TOKEN_KIND?.defaultValue).toBe(config.tokenKind);
    expect(byName.VRM_LOCATION_PRECISION?.defaultValue).toBe(config.locationPrecision);
    expect(byName.LOG_LEVEL?.defaultValue).toBe(config.logLevel);
    expect(byName.MCP_TRANSPORT?.defaultValue).toBe(config.transport);
    expect(byName.VRM_TOOLSETS?.kind).toBe("custom");
    expect(byName.MCP_HTTP_CREDENTIAL_MODE?.defaultValue).toBe(config.http.credentialMode);
    expect(byName.MCP_HTTP_BEHIND_TLS?.defaultValue).toBe(config.http.behindTls);
    expect(byName.MCP_HTTP_MAX_BODY_BYTES?.defaultValue).toBe(config.http.maxBodyBytes);
    expect(byName.MCP_HTTP_RATE_LIMIT?.defaultValue).toBe(config.http.rateLimitPerMinute);
    expect(byName.MCP_HTTP_DRAIN_TIMEOUT_MS?.defaultValue).toBe(config.http.drainTimeoutMs);
    expect(byName.MCP_HTTP_ALLOW_UNAUTHENTICATED?.defaultValue).toBe(config.http.allowUnauthenticated);
  });

  it("generates the configuration page from the real schema", async () => {
    const text = await generateConfiguration();
    expect(text).toContain("| `VRM_TIMEOUT_MS`");
    expect(text).toContain("Unofficial project, not affiliated with or endorsed by Victron Energy.");
  });
});
