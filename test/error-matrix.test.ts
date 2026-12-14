/**
 * The error-path matrix: every registered tool against every way VRM (or the network in between)
 * can fail. Each cell calls the tool through a real MCP client and checks the structured error
 * contract the model relies on: code, retryable, retryAfterSeconds, httpStatus and the hint, plus
 * that no token appears anywhere in the result.
 *
 * Every failing body below quotes the access token, as a misbehaving proxy or a verbose upstream
 * error page might. The contract is that the token still never reaches the model.
 *
 * The tool list comes from the registry, so a new tool joins the matrix without editing this file;
 * the first test pins that the matrix and the registry agree.
 */
import { describe, expect, it, vi } from "vitest";
import { ERROR_DEFAULTS } from "../src/vrm/errors.js";
import { connectHttp } from "./support/clients.js";
import { inspectorOutputViolation } from "./support/contract.js";
import { ALL_TOOLSETS_ENV, readDefinitions } from "./support/catalog.js";
import { faultServer, resetAfter, slowLorisBody } from "./support-matrix/fault-server.js";
import { minimalArgs } from "./support-matrix/minimal-args.js";
import type { Reply } from "./support-matrix/fault-server.js";
import type { ToolErrorPayload } from "../src/registry.js";
import type { VrmErrorCode } from "../src/vrm/errors.js";
import type { Tool } from "@modelcontextprotocol/client";
import { structuredOf } from "./support/tool-error.js";

const TOKEN = ALL_TOOLSETS_ENV.VRM_TOKEN;
/** The ManualClock starts at 2026-12-07T12:00:00Z; this is two minutes later. */
const IN_TWO_MINUTES = "Mon, 07 Dec 2026 12:02:00 GMT";

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Reply => {
  return () =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
};
const raw = (status: number, body: string, contentType: string): Reply => {
  return () => new Response(body, { status, headers: { "content-type": contentType } });
};
const hang: Reply = (signal) =>
  new Promise<Response>((_resolve, reject) => {
    signal?.addEventListener("abort", () => {
      reject(signal.reason as Error);
    });
  });

const leaky = { success: false, errors: `Token ${TOKEN} is not valid for this request` };
const htmlPage = `<!DOCTYPE html><html><body><h1>502 Bad Gateway</h1><p>X-Authorization: Token ${TOKEN}</p></body></html>`;

/**
 * Documented per-tool differences, keyed by case name then tool. vrm_download_report reads its
 * body as an opaque file; a JSON body there means "VRM sent an error instead of the file"
 * (src/vrm/endpoints/reports.ts), so unparseable JSON is api_error, not invalid_response.
 */
const TOOL_EXCEPTIONS: Readonly<Record<string, Readonly<Record<string, Partial<Case>>>>> = {
  "truncated JSON": {
    vrm_download_report: { code: "api_error", why: /^VRM sent JSON instead of a report file$/ },
    // gps-download answers KML; a body that is neither KML nor a JSON failure is not readable.
    vrm_get_gps_track: { why: /^expected a KML document from gps-download$/ }
  }
};

/**
 * Composite tools read several sources. A partial failure is a degraded answer (their own tests);
 * here every source gets the same fault, so the call fails with that fault. Rate limits and bad
 * tokens are thrown as they are; any other retryable fault gets a hint naming the tool to call
 * again (mostActionable in src/dto/composites.ts).
 */
const COMPOSITES: ReadonlySet<string> = new Set(["vrm_get_live_status", "vrm_site_health_check"]);

interface Case {
  readonly name: string;
  readonly reply: Reply;
  readonly code: VrmErrorCode;
  readonly retryable: boolean;
  readonly httpStatus?: number;
  readonly retryAfterSeconds?: number;
  /** Extra environment (the timeout cases lower VRM_TIMEOUT_MS to its 1 s minimum). */
  readonly env?: Record<string, string>;
  /** Asserted against error.why. */
  readonly why?: RegExp;
  /** error.message when it is not the code's default summary. */
  readonly message?: string;
}

const CASES: readonly Case[] = [
  { name: "401", reply: json(401, leaky), code: "auth", retryable: false, httpStatus: 401 },
  { name: "403", reply: json(403, leaky), code: "forbidden", retryable: false, httpStatus: 403 },
  { name: "404", reply: json(404, leaky), code: "not_found", retryable: false, httpStatus: 404 },
  { name: "422", reply: json(422, leaky), code: "bad_request", retryable: false, httpStatus: 422 },
  {
    name: "429 with Retry-After in seconds",
    reply: json(429, leaky, { "retry-after": "120" }),
    code: "rate_limited",
    retryable: true,
    httpStatus: 429,
    retryAfterSeconds: 120
  },
  {
    name: "429 with Retry-After as an HTTP-date",
    reply: json(429, leaky, { "retry-after": IN_TWO_MINUTES }),
    code: "rate_limited",
    retryable: true,
    httpStatus: 429,
    retryAfterSeconds: 120
  },
  { name: "500", reply: json(500, leaky), code: "upstream_unavailable", retryable: true, httpStatus: 500 },
  {
    name: "502 with an HTML body",
    reply: raw(502, htmlPage, "text/html"),
    code: "upstream_unavailable",
    retryable: true,
    httpStatus: 502,
    why: /^HTTP 502 with an HTML error page$/
  },
  {
    name: "200 with an HTML body",
    reply: raw(200, htmlPage, "text/html; charset=utf-8"),
    code: "upstream_unavailable",
    retryable: true,
    httpStatus: 200,
    why: /HTML page instead of data/
  },
  {
    name: "200 with success:false",
    reply: json(200, leaky),
    code: "api_error",
    retryable: false,
    httpStatus: 200
  },
  {
    name: "truncated JSON",
    reply: raw(200, `{"success":true,"records":[{"idSite":151734,"name":"${TOKEN}`, "application/json"),
    code: "invalid_response",
    retryable: false,
    httpStatus: 200,
    why: /not valid JSON/
  },
  {
    name: "connection reset mid-body",
    reply: () =>
      new Response(resetAfter(`{"success":true,"note":"${TOKEN}`), {
        status: 200,
        headers: { "content-type": "application/json" }
      }),
    code: "network",
    retryable: true,
    why: /^connection dropped while reading the response: terminated$/
  },
  {
    name: "timeout before the headers",
    reply: hang,
    code: "timeout",
    retryable: true,
    env: { VRM_TIMEOUT_MS: "1000" },
    why: /^no complete response within 1000 ms$/
  },
  {
    name: "slow-loris body",
    reply: () => new Response(slowLorisBody(150), { status: 200, headers: { "content-type": "application/json" } }),
    code: "timeout",
    retryable: true,
    env: { VRM_TIMEOUT_MS: "1000" },
    why: /^no complete response within 1000 ms$/
  },
  {
    name: "cross-host 302",
    reply: () => new Response(null, { status: 302, headers: { location: "https://attacker.example/steal" } }),
    code: "invalid_response",
    retryable: false,
    message: "VRM answered with a redirect that was not followed",
    why: /^it points to another host \(attacker\.example\), and the token is never sent to another host$/
  }
];

/** Tools whose own errorHints replace the default hint, keyed by tool then code. */
// Write tools (ADR-012) map VRM errors through the gate; src/tools/write.test.ts covers them.
const definitions = readDefinitions();
const expectedHint = (toolName: string, code: VrmErrorCode): string =>
  COMPOSITES.has(toolName) && ERROR_DEFAULTS[code].retryable && code !== "rate_limited"
    ? `Every VRM source of ${toolName} failed. Call ${toolName} again in a minute.`
    : (definitions.find((def) => def.name === toolName)?.errorHints?.[code]?.hint ?? ERROR_DEFAULTS[code].hint);

async function listAll(): Promise<Tool[]> {
  const { client, close } = await connectHttp(faultServer(ALL_TOOLSETS_ENV, json(500, {})).factory, "modern");
  try {
    return (await client.listTools()).tools;
  } finally {
    await close();
  }
}

const tools = await listAll();

// The timeout and slow-loris cells each wait for real (1 s per attempt, three attempts); running a
// whole row at once keeps the file at a few seconds per row instead of a minute.
vi.setConfig({ maxConcurrency: tools.length });

describe("error matrix", () => {
  it("covers every registered tool, so a new tool joins the matrix automatically", () => {
    expect(tools.map((tool) => tool.name).sort()).toEqual(definitions.map((def) => def.name).sort());
    expect(tools).toHaveLength(definitions.length);
  });

  it("uses an Inspector check that rejects the old { error } structuredContent (regression: WS4 F1)", () => {
    for (const tool of tools) {
      const old = {
        isError: true,
        structuredContent: { error: { code: "auth", message: "m", retryable: false, hint: "h" } }
      };
      expect(inspectorOutputViolation(tool, old), tool.name).toMatch(/must have required property/);
      expect(inspectorOutputViolation(tool, { isError: false })).toMatch(/returned no structured content/);
      expect(inspectorOutputViolation(tool, { isError: true })).toBeUndefined();
    }
  });

  describe.each(CASES)("$name", (base) => {
    it.concurrent.each(tools.map((tool) => [tool.name, tool] as const))(
      "%s returns the structured error contract",
      async (_name, tool) => {
        const fault: Case = { ...base, ...TOOL_EXCEPTIONS[base.name]?.[tool.name] };
        const server = faultServer({ ...ALL_TOOLSETS_ENV, ...fault.env }, fault.reply);
        const { client, close } = await connectHttp(server.factory, "modern");
        let result: Awaited<ReturnType<typeof client.callTool>>;
        try {
          result = await client.callTool({ name: tool.name, arguments: minimalArgs(tool) });
        } finally {
          await close();
        }
        // The call got past input validation and reached VRM with the token.
        expect(server.urls.length, `${tool.name} sent no VRM request`).toBeGreaterThanOrEqual(1);
        expect(server.authHeaders[0]).toBe(`Token ${TOKEN}`);

        expect(result.isError).toBe(true);
        // Valid against the listed outputSchema the way MCP Inspector checks it (WS4 F1): an error
        // carries no structuredContent, its structured error is the JSON text block.
        expect(result.structuredContent).toBeUndefined();
        expect(inspectorOutputViolation(tool, result)).toBeUndefined();
        const error = (structuredOf(result) as { error: ToolErrorPayload }).error;
        expect(error.code).toBe(fault.code);
        expect(error.retryable).toBe(fault.retryable);
        expect(error.retryAfterSeconds).toBe(fault.retryAfterSeconds);
        if (error.vrmErrorCode === "local_rate_limit") {
          // A tool whose first request got the 429 and was tolerated (an optional timezone lookup)
          // is then stopped by the local limiter, which VRM's Retry-After blocked: same code and
          // wait, no HTTP status because no request was sent.
          expect(fault.code).toBe("rate_limited");
          expect(error.httpStatus).toBeUndefined();
        } else {
          expect(error.httpStatus).toBe(fault.httpStatus);
        }
        expect(error.hint).toBe(expectedHint(tool.name, fault.code));
        expect(error.message).toBe(fault.message ?? ERROR_DEFAULTS[fault.code].what);
        if (fault.why !== undefined) expect(error.why).toMatch(fault.why);

        // The readable text says the same thing as the structured error.
        const text = (result.content[0] as { text: string }).text;
        expect(text).toContain(`${tool.name} failed: ${error.message}.`);
        expect(text).toContain(
          `Retryable: ${fault.retryable ? "yes" : "no"}${fault.retryAfterSeconds === undefined ? "" : `, after ${fault.retryAfterSeconds} s`}.`
        );

        // No token anywhere: not in the result, not in the logs.
        expect(JSON.stringify(result)).not.toContain(TOKEN);
        expect(server.logs.join("\n")).not.toContain(TOKEN);
      }
    );
  });
});
