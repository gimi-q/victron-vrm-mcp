/**
 * What a tool call can ask of the human behind the client: the view of one tools/call that the
 * write gate (src/write/gate.ts) needs to request approval, built from the SDK request context.
 *
 * Two protocol eras ask differently:
 * - 2026-07-28 (modern): no server-to-client requests. The tool returns input_required with an
 *   embedded elicitation; the client asks the human and calls the tool again with the answer in
 *   inputResponses and the server's requestState echoed back. Works on stateless HTTP.
 * - 2025-era (legacy): the server sends elicitation/create while the call is open. Only possible on
 *   a connection that declared the capability at initialize (stdio); stateless legacy HTTP has none.
 *
 * Runtime-agnostic: no Node imports.
 */
import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";
import type {
  ClientCapabilities,
  ElicitRequestFormParams,
  ElicitResult,
  McpServer,
  ServerContext
} from "@modelcontextprotocol/server";

export interface Interaction {
  /** The request was made on the 2026-07-28 revision (input_required round trips). */
  readonly modern: boolean;
  /** The client declared form elicitation for this request (modern) or this connection (legacy). */
  readonly canElicit: boolean;
  /** Answers a retried modern request carries, keyed as the server asked. Untrusted. */
  readonly inputResponses: Readonly<Record<string, unknown>> | undefined;
  /** The requestState a retried modern request echoes back. Untrusted until verified. */
  readonly requestState: string | undefined;
  /** Legacy era only: asks the human now and waits at most `timeoutMs`. */
  elicit(params: ElicitRequestFormParams, timeoutMs: number): Promise<ElicitResult>;
}

/** The parts of the SDK context and server this module reads; narrow so tests can fake them. */
export interface InteractionSource {
  readonly envelope?: Readonly<Record<string, unknown>> | undefined;
  readonly inputResponses?: Readonly<Record<string, unknown>> | undefined;
  readonly requestState: () => unknown;
  readonly connectionCapabilities: () => ClientCapabilities | undefined;
  readonly elicitInput: (params: ElicitRequestFormParams, options: { timeout: number }) => Promise<ElicitResult>;
}

/** `elicitation: {}` counts as form support (the pre-mode rule of the specification). */
function formElicitation(capabilities: unknown): boolean {
  if (capabilities === null || typeof capabilities !== "object") return false;
  const elicitation = (capabilities as { elicitation?: unknown }).elicitation;
  if (elicitation === null || typeof elicitation !== "object") return false;
  const modes = elicitation as { form?: unknown; url?: unknown };
  return modes.form !== undefined || modes.url === undefined;
}

/** Reads the source lazily: read-only tools never touch the approval parts of the context. */
export function interactionFrom(source: InteractionSource): Interaction {
  const envelope = source.envelope ?? {};
  const modern = envelope[PROTOCOL_VERSION_META_KEY] !== undefined;
  return {
    modern,
    get canElicit() {
      return formElicitation(modern ? envelope[CLIENT_CAPABILITIES_META_KEY] : source.connectionCapabilities());
    },
    get inputResponses() {
      return source.inputResponses;
    },
    get requestState() {
      const state = source.requestState();
      return typeof state === "string" ? state : undefined;
    },
    elicit: (params, timeoutMs) => source.elicitInput(params, { timeout: timeoutMs })
  };
}

export function interactionOf(server: McpServer, ctx: ServerContext): Interaction {
  return interactionFrom({
    envelope: ctx.mcpReq.envelope,
    inputResponses: ctx.mcpReq.inputResponses,
    requestState: () => ctx.mcpReq.requestState(),
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- only read for 2025-era requests, where it stays the initialize-scoped value
    connectionCapabilities: () => server.server.getClientCapabilities(),
    // eslint-disable-next-line @typescript-eslint/no-deprecated -- the only way to ask on a 2025-era connection; modern requests use input_required
    elicitInput: (params, options) => ctx.mcpReq.elicitInput(params, options)
  });
}
