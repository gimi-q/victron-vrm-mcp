/**
 * Errors outside tools/call, and the error-code reference resource.
 *
 * Tools report failures in their result (isError plus a JSON text block {"error": ...}). resources/read,
 * prompts/get and completion/complete can only fail with a JSON-RPC error, so toProtocolError maps
 * the same taxonomy onto one: a problem with the request (bad id, foreign site, unknown resource)
 * is -32602 Invalid Params, anything else -32603 Internal Error. `error.data` carries the same
 * code, retryable, retryAfterSeconds and hint fields as a tool's structured error.
 *
 * The reference (vrm://reference/errors) is generated from VRM_ERROR_CODES / ERROR_DEFAULTS in
 * src/vrm/errors.ts and DEFAULT_NEXT_TOOL in src/registry.ts. SERVER_ERRORS covers the two codes the
 * registry raises itself; its type forces an entry for every such code, and
 * src/mcp/errors.test.ts checks the wording against what the registry really returns.
 *
 * Runtime-agnostic: no Node imports.
 */
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import * as z from "zod";
import { DEFAULT_NEXT_TOOL } from "../registry.js";
import { ERROR_DEFAULTS, VRM_ERROR_CODES, isVrmError } from "../vrm/errors.js";
import type { ToolErrorCode } from "../registry.js";
import type { VrmErrorCode } from "../vrm/errors.js";

/** VrmError codes that mean the request itself is wrong, not VRM or this server. */
export const INVALID_PARAMS_CODES: ReadonlySet<VrmErrorCode> = new Set([
  "bad_request",
  "site_not_allowed",
  "not_found"
]);

export const INTERNAL_HINT = "This is a bug in the server, not in VRM. Report it with the request that failed.";

export interface ProtocolErrorData {
  readonly code: ToolErrorCode;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
  readonly hint: string;
}

/** Maps any failure to a JSON-RPC error. VrmError messages are already free of secrets. */
export function toProtocolError(error: unknown): ProtocolError {
  if (!isVrmError(error)) {
    const data: ProtocolErrorData = { code: "internal", retryable: false, hint: INTERNAL_HINT };
    return new ProtocolError(ProtocolErrorCode.InternalError, "Internal error in this MCP server", data);
  }
  const data: ProtocolErrorData = {
    code: error.code,
    retryable: error.retryable,
    ...(error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: error.retryAfterSeconds }),
    hint: error.hint
  };
  const jsonRpcCode = INVALID_PARAMS_CODES.has(error.code)
    ? ProtocolErrorCode.InvalidParams
    : ProtocolErrorCode.InternalError;
  return new ProtocolError(jsonRpcCode, error.message, data);
}

// ---------------------------------------------------------------------------------------------
// vrm://reference/errors
// ---------------------------------------------------------------------------------------------

type ServerErrorCode = Exclude<ToolErrorCode, VrmErrorCode>;

/** The codes the registry raises itself (src/registry.ts callTool / toPayload), with its wording. */
export const SERVER_ERRORS: Readonly<Record<ServerErrorCode, { readonly summary: string; readonly hint: string }>> = {
  output_too_large: {
    summary: "The result is over the output budget (VRM_MAX_OUTPUT_BYTES)",
    hint: "Ask for less: a shorter time range, fewer attribute codes or a summary. The operator can raise VRM_MAX_OUTPUT_BYTES."
  },
  internal: {
    summary: "Internal error in this MCP server",
    hint: "This is a bug in the server, not in VRM. Report it with the tool name and arguments."
  }
};

export const ErrorCodeEntry = z.object({
  code: z.string(),
  source: z.enum(["vrm", "server"]),
  retryable: z.boolean(),
  summary: z.string(),
  hint: z.string(),
  nextTool: z.string().nullable()
});

export const ErrorReference = z.object({
  toolErrors: z.object({
    where: z.string(),
    fields: z.record(z.string(), z.string())
  }),
  protocolErrors: z.array(z.object({ jsonRpcCode: z.int(), when: z.string() })),
  codes: z.array(ErrorCodeEntry)
});
export type ErrorReference = z.infer<typeof ErrorReference>;

const nextTool = (code: ToolErrorCode): string | null => DEFAULT_NEXT_TOOL[code] ?? null;

export function errorReference(): ErrorReference {
  const vrm = VRM_ERROR_CODES.map((code) => ({
    code,
    source: "vrm" as const,
    retryable: ERROR_DEFAULTS[code].retryable,
    summary: ERROR_DEFAULTS[code].what,
    hint: ERROR_DEFAULTS[code].hint,
    nextTool: nextTool(code)
  }));
  const server = (Object.keys(SERVER_ERRORS) as ServerErrorCode[]).map((code) => ({
    code,
    source: "server" as const,
    retryable: false,
    summary: SERVER_ERRORS[code].summary,
    hint: SERVER_ERRORS[code].hint,
    nextTool: nextTool(code)
  }));
  return {
    toolErrors: {
      where:
        'A failed tool call has isError true, a readable text block and a second text block with {"error": {...}} as JSON; it has no structuredContent.',
      fields: {
        code: "One of the codes below.",
        message: "One-line summary.",
        why: "The cause, in VRM's words when available (optional).",
        httpStatus: "HTTP status VRM answered with (optional).",
        retryable: "Whether the same call can succeed later.",
        retryAfterSeconds: "Seconds to wait before retrying (optional).",
        hint: "What to do next. A tool may override the default hint below.",
        nextTool: "A tool that helps, when it is enabled on this server (optional).",
        vrmErrorCode: "VRM's own error_code (optional)."
      }
    },
    protocolErrors: [
      {
        jsonRpcCode: ProtocolErrorCode.InvalidParams,
        when: "resources/read, prompts/get or completion/complete with a bad argument, a site outside VRM_ALLOWED_SITES or an unknown resource. error.data holds code, retryable and hint."
      },
      {
        jsonRpcCode: ProtocolErrorCode.InternalError,
        when: "resources/read or prompts/get failed on the VRM side or in this server. error.data holds code, retryable, retryAfterSeconds and hint."
      }
    ],
    codes: [...vrm, ...server]
  };
}
