/**
 * registerVrmTool is the only way to add a tool. It enforces, at registration time and again in
 * the invariant test (test/invariants.test.ts), everything a reviewer would otherwise check by
 * hand:
 *
 * - SEP-986 tool names (plus this project's `vrm_` snake_case convention), unique per server
 * - a non-empty title
 * - the description lint (DESCRIPTION_RULES: length, states its purpose, units or limits when
 *   numbers are involved, no placeholders, plain ASCII punctuation)
 * - zod object schemas for input (strict, every parameter described) and output
 * - annotations with truthful read-only defaults; a tool that is not read-only must be in the
 *   `write` toolset, and every `write` tool must say it is not read-only (ADR-012)
 * - a toolset tag
 *
 * At call time the wrapper:
 * - gives the handler a per-call VrmClient that records data provenance
 * - validates the handler's DTO against its output schema, then sanitises every string in it
 * - wraps it as { data, meta: { demo, asOf, stale, cached } } in structuredContent, with the same
 *   JSON as the text content
 * - appends files from withAttachments() as embedded resource blocks after the text block (never
 *   in structuredContent; see registry-attachments.ts)
 * - enforces the output budget (VRM_MAX_OUTPUT_BYTES, attached files included) with a clear isError
 * - maps any failure to the error contract (see errorResult)
 * - passes an input_required result (the write gate asking the human, see src/interaction.ts)
 *   through untouched
 *
 * Tools are queued and only handed to the SDK by finalizeTools(), in a deterministic order
 * (toolset order, then name), after toolset / allowlist / read-only selection.
 */
import { isInputRequiredResult } from "@modelcontextprotocol/server";
import * as z from "zod";
import { interactionOf } from "./interaction.js";
import { hasNumericType, openObjects, portableJsonSchema } from "./json-schema.js";
import { base64Length, splitAttachments, toResourceBlock } from "./registry-attachments.js";
import { MAX_WHY_LENGTH, sanitizeRedacted } from "./sanitize.js";
import { TOOLSET_NAMES, selectTools } from "./toolsets.js";
import { isVrmError } from "./vrm/errors.js";
import { RecordingVrmClient } from "./vrm/provenance.js";
import type { Interaction } from "./interaction.js";
import type { JsonSchema } from "./json-schema.js";
import type { WithAttachments } from "./registry-attachments.js";
import type { Logger } from "./log.js";
import type { Selection, ToolsetName } from "./toolsets.js";
import type { VrmErrorCode } from "./vrm/errors.js";
import type { VrmClient } from "./vrm/http.js";
import type { WriteDeps } from "./write/state.js";
import type {
  CallToolResult,
  InputRequiredResult,
  McpServer,
  ServerContext,
  StandardSchemaWithJSON,
  ToolAnnotations
} from "@modelcontextprotocol/server";

// ---------------------------------------------------------------------------------------------
// Definitions
// ---------------------------------------------------------------------------------------------

/** What a handler may read from the configuration. */
export interface ToolConfig {
  readonly maxOutputBytes: number;
  readonly exposePii: boolean;
  readonly locationPrecision: "none" | "city" | "exact";
}

export interface ToolContext {
  /** Per-call client; records provenance for the result's meta block. */
  readonly vrm: VrmClient;
  readonly config: ToolConfig;
  readonly logger: Logger;
  /** Aborted when the client cancels the call. Pass it to every VRM request. */
  readonly signal: AbortSignal | undefined;
  readonly now: () => number;
  /**
   * Sends an MCP progress notification for this call (progress and total in the tool's own unit,
   * e.g. sites). Undefined when the client did not ask for progress (no progressToken).
   */
  readonly progress?: ProgressReporter | undefined;
  /** What this call can ask of the human (approval of a write); see src/interaction.ts. */
  readonly interaction: Interaction;
}

export type ProgressReporter = (progress: number, total: number, message?: string) => void;

/** The part of the SDK's request context that progress reporting needs. */
export interface ProgressSource {
  readonly _meta?: { readonly progressToken?: string | number | undefined } | undefined;
  readonly notify: (notification: {
    method: "notifications/progress";
    params: { progressToken: string | number; progress: number; total: number; message?: string };
  }) => Promise<void>;
}

/** At most one progress notification per this many ms (about 4 per second); the final one always goes. */
export const PROGRESS_INTERVAL_MS = 250;

/**
 * A reporter that sends notifications/progress with the client's progressToken, or undefined when
 * there is none. Values only ever increase (a value not above the last one sent is dropped).
 * Notifications are throttled to PROGRESS_INTERVAL_MS, except the final one (progress >= total).
 * Progress is best effort: a failed send is logged at debug and never fails the tool call.
 */
export function progressReporter(
  source: ProgressSource,
  options: { readonly now: () => number; readonly logger: Logger }
): ProgressReporter | undefined {
  const progressToken = source._meta?.progressToken;
  if (progressToken === undefined) return undefined;
  let lastProgress = Number.NEGATIVE_INFINITY;
  let lastSentAt = Number.NEGATIVE_INFINITY;
  return (progress, total, message) => {
    if (!(progress > lastProgress)) return;
    const at = options.now();
    if (progress < total && at - lastSentAt < PROGRESS_INTERVAL_MS) return;
    lastProgress = progress;
    lastSentAt = at;
    source
      .notify({
        method: "notifications/progress",
        params: { progressToken, progress, total, ...(message === undefined ? {} : { message }) }
      })
      .catch((error: unknown) => {
        options.logger.debug("progress notification not sent", {
          why: error instanceof Error ? error.message : String(error)
        });
      });
  };
}

export type ToolErrorCode = VrmErrorCode | "output_too_large" | "internal";

export interface ErrorHint {
  readonly hint?: string;
  readonly nextTool?: string;
}

interface ToolDefinitionBase {
  /** SEP-986 name, `vrm_` + snake_case. */
  readonly name: string;
  /** Human display name. */
  readonly title: string;
  /** What the tool does, when to use it, units and limits. Linted by DESCRIPTION_RULES. */
  readonly description: string;
  readonly toolset: ToolsetName;
  /** Overrides on top of READ_ONLY_ANNOTATIONS. */
  readonly annotations?: Partial<ToolAnnotations>;
  /** Per-error-code hint and next-tool overrides for this tool. */
  readonly errorHints?: Partial<Record<ToolErrorCode, ErrorHint>>;
}

export interface VrmToolDef<
  I extends z.ZodObject = z.ZodObject,
  O extends z.ZodObject = z.ZodObject
> extends ToolDefinitionBase {
  /** Strict zod object; every property needs a .describe(). */
  readonly input: I;
  /** zod object describing `data` in the result (the registry adds the meta envelope). */
  readonly output: O;
  /**
   * Returns the DTO, or withAttachments(dto, files) to send files as embedded resources. Only the
   * write gate returns an InputRequiredResult (asking the human before it writes).
   */
  readonly handler: (
    args: z.output<I>,
    ctx: ToolContext
  ) => Promise<z.input<O> | WithAttachments<z.input<O>> | InputRequiredResult>;
}

/** A definition with its handler types erased, for collections of tools. */
export type AnyVrmToolDef = ToolDefinitionBase & {
  readonly input: z.ZodObject;
  readonly output: z.ZodObject;
  readonly handler: (args: never, ctx: ToolContext) => Promise<unknown>;
};

/** Identity function that infers handler types from the schemas. */
export function defineTool<I extends z.ZodObject, O extends z.ZodObject>(def: VrmToolDef<I, O>): VrmToolDef<I, O> {
  return def;
}

/**
 * Truthful defaults for every v1 tool: they only read (readOnly, not destructive), repeating a call
 * has no extra effect (idempotent), and they talk to a third-party cloud service outside the
 * user's machine whose data changes over time (openWorld).
 */
export const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true
} as const satisfies ToolAnnotations;

export function effectiveAnnotations(def: ToolDefinitionBase): ToolAnnotations {
  return { ...READ_ONLY_ANNOTATIONS, ...def.annotations };
}

// ---------------------------------------------------------------------------------------------
// Validation rules
// ---------------------------------------------------------------------------------------------

/** SEP-986: 1-128 chars of [A-Za-z0-9_.-]. */
export const SEP_986_NAME = /^[A-Za-z0-9_.-]{1,128}$/;
/** Project convention on top of SEP-986. */
export const PROJECT_NAME = /^vrm_[a-z0-9]+(?:_[a-z0-9]+)*$/;

/** Verbs a description may start with: the first word must say what the tool does. */
export const PURPOSE_VERBS = [
  "Get",
  "List",
  "Search",
  "Find",
  "Check",
  "Show",
  "Summarise",
  "Summarize",
  "Download",
  "Read",
  "Look",
  "Compare",
  "Explain",
  "Count",
  "Report"
] as const;

/** First words a write tool's description may start with instead (ADR-012). */
export const WRITE_VERBS = ["Clear", "Create", "Update", "Delete", "Add", "Remove", "Set", "Reset"] as const;

/** Words that show a description states units or limits (case-insensitive). */
export const UNITS_OR_LIMITS_WORDS =
  /\b(unix|epoch|seconds?|milliseconds?|minutes?|hours?|days?|watts?|kilowatts?|volts?|amps?|amperes?|percent|celsius|degrees|bytes?|max(imum)?|min(imum)?|limits?|at most|up to|between|range|page|count|integers?|ids?)\b/i;
/** Unit symbols, case-sensitive and only next to a number, in parentheses or after "in": "5 kWh", "(V)", "in W". */
export const UNIT_SYMBOLS = /(\d\s?|\(|\bin\s)(W|kW|Wh|kWh|V|A|Hz|VA|ms|s)\b|%/;

export function statesUnitsOrLimits(description: string): boolean {
  return UNITS_OR_LIMITS_WORDS.test(description) || UNIT_SYMBOLS.test(description);
}

export interface DescriptionRule {
  readonly id: string;
  /** Returns a problem description, or undefined when the rule passes. */
  readonly check: (def: {
    readonly description: string;
    readonly numeric: boolean;
    readonly readOnly: boolean;
  }) => string | undefined;
}

export const DESCRIPTION_RULES: readonly DescriptionRule[] = [
  {
    id: "min-length",
    check: ({ description }) =>
      description.length >= 80
        ? undefined
        : `is ${description.length} chars; needs at least 80 (purpose, when to use, units)`
  },
  {
    id: "max-length",
    check: ({ description }) =>
      description.length <= 1024 ? undefined : `is ${description.length} chars; at most 1024`
  },
  {
    id: "states-purpose",
    check: ({ description, readOnly }) => {
      const first = (/^\S*/.exec(description) as RegExpExecArray)[0];
      const verbs: readonly string[] = readOnly ? PURPOSE_VERBS : WRITE_VERBS;
      return verbs.includes(first) ? undefined : `must start with a purpose verb (${verbs.join(", ")}), not "${first}"`;
    }
  },
  {
    id: "units-when-numeric",
    check: ({ description, numeric }) =>
      !numeric || statesUnitsOrLimits(description)
        ? undefined
        : "involves numbers, so it must state units or limits (e.g. Unix seconds, W, kWh, max 100)"
  },
  {
    id: "no-placeholder",
    check: ({ description }) =>
      /\b(TODO|TBD|FIXME|lorem ipsum)\b/i.test(description) ? "contains a placeholder" : undefined
  },
  {
    id: "ascii-punctuation",
    check: ({ description }) =>
      /[\u2013\u2014\u2018\u2019\u201C\u201D]/.test(description)
        ? "uses typographic dashes or quotes; use ASCII"
        : undefined
  }
];

export class ToolDefinitionError extends Error {
  override readonly name = "ToolDefinitionError";
}

const jsonSchemaOf = (schema: z.ZodType, io: "input" | "output"): JsonSchema =>
  z.toJSONSchema(schema, { target: "draft-2020-12", io });

/** Every problem with a definition; empty when it is valid. Shared by registration and the invariant test. */
export function validateToolDefinition(
  def: AnyVrmToolDef,
  rules: readonly DescriptionRule[] = DESCRIPTION_RULES
): string[] {
  const problems: string[] = [];
  const add = (what: string) => problems.push(`${def.name}: ${what}`);
  if (!SEP_986_NAME.test(def.name)) add("name breaks SEP-986 (1-128 chars of A-Z a-z 0-9 _ . -)");
  else if (!PROJECT_NAME.test(def.name)) add("name must be vrm_ followed by lower snake_case");
  if (def.title.trim() === "") add("title is empty");
  if (def.title.length > 80) add("title is longer than 80 chars");
  if (!(TOOLSET_NAMES as readonly string[]).includes(def.toolset)) add(`unknown toolset "${def.toolset}"`);

  const inputIsObject = def.input instanceof z.ZodObject;
  const outputIsObject = def.output instanceof z.ZodObject;
  if (!inputIsObject) add("input must be a z.object");
  if (!outputIsObject) add("output must be a z.object");
  let numeric = false;
  if (inputIsObject) {
    const input = jsonSchemaOf(def.input, "input");
    if (input.additionalProperties !== false) add("input must be strict (z.strictObject or .strict())");
    // zod always emits `properties` for an object schema.
    const properties = input.properties as Record<string, JsonSchema>;
    for (const [key, property] of Object.entries(properties)) {
      if (typeof property.description !== "string" || property.description === "") {
        add(`input property "${key}" has no .describe()`);
      }
    }
    numeric = hasNumericType(input);
  }
  if (outputIsObject) numeric ||= hasNumericType(jsonSchemaOf(def.output, "output"));

  const annotations = effectiveAnnotations(def);
  const readOnly = annotations.readOnlyHint !== false;
  for (const rule of rules) {
    const problem = rule.check({ description: def.description, numeric, readOnly });
    if (problem !== undefined) add(`description ${problem} [${rule.id}]`);
  }

  if (typeof annotations.readOnlyHint !== "boolean") add("annotations.readOnlyHint must be a boolean");
  if (annotations.readOnlyHint === true && annotations.destructiveHint !== false) {
    add("a read-only tool must have destructiveHint false");
  }
  if (readOnly === (def.toolset === "write")) {
    add("tools in the write toolset, and only they, must have readOnlyHint false");
  }
  for (const hint of Object.values(def.errorHints ?? {})) {
    if (hint.nextTool !== undefined && !PROJECT_NAME.test(hint.nextTool))
      add(`errorHints names an invalid tool "${hint.nextTool}"`);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------
// Schemas as the SDK sees them
// ---------------------------------------------------------------------------------------------

/**
 * Wraps a zod schema as a Standard Schema whose JSON Schema form is portable (see json-schema.ts).
 * Validation is still zod's.
 */
export function portableSchema<S extends z.ZodType>(
  schema: S,
  options: { readonly openObjects?: boolean } = {}
): StandardSchemaWithJSON<z.input<S>, z.output<S>> {
  const memo: Partial<Record<"input" | "output", JsonSchema>> = {};
  const portable = (io: "input" | "output") => portableJsonSchema(jsonSchemaOf(schema, io));
  const json = (io: "input" | "output") =>
    (memo[io] ??= options.openObjects === true ? openObjects(portable(io)) : portable(io));
  return {
    "~standard": {
      version: 1,
      vendor: "vrm-mcp",
      validate: (value: unknown) => schema["~standard"].validate(value),
      jsonSchema: { input: () => json("input"), output: () => json("output") }
    }
  };
}

/**
 * The meta envelope every tool result carries. Its fields are documented once in the server
 * instructions (src/server.ts INSTRUCTIONS) rather than on all ~30 tool schemas, where the same five
 * descriptions cost about 4,300 tokens of tools/list.
 */
export const ResultMetaSchema = z.object({
  demo: z.boolean(),
  asOf: z.string(),
  stale: z.boolean(),
  cached: z.boolean()
});

export function resultSchema<O extends z.ZodObject>(output: O) {
  return z.object({ data: output, meta: ResultMetaSchema });
}

// ---------------------------------------------------------------------------------------------
// Error contract
// ---------------------------------------------------------------------------------------------

export interface ToolErrorPayload {
  readonly code: ToolErrorCode;
  readonly message: string;
  readonly why?: string;
  readonly httpStatus?: number;
  readonly retryable: boolean;
  readonly retryAfterSeconds?: number;
  readonly hint: string;
  readonly nextTool?: string;
  readonly vrmErrorCode?: string;
}

/** Next tool to suggest per error code, when the tool itself does not say otherwise. */
export const DEFAULT_NEXT_TOOL: Partial<Record<ToolErrorCode, string>> = {
  forbidden: "vrm_list_installations",
  not_found: "vrm_list_installations",
  site_not_allowed: "vrm_list_installations"
};

const compact = <T extends object>(value: T): T =>
  Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined)) as T;

/**
 * Builds the isError result: one text block for people, one with the structured error as JSON
 * (`{"error": {...}}`), and no structuredContent.
 *
 * Why no structuredContent: the listed outputSchema describes a success ({ data, meta }), and
 * clients validate structuredContent against it even when isError is true (MCP Inspector 2.18
 * does), so an `{ error }` object there shows up as a schema violation instead of the hint
 * (release review WS4 F1). A oneOf error branch in every outputSchema would fix that too, but
 * would cost tokens on every tool in tools/list and make each success schema harder to read.
 *
 * Every string is sanitised again here as the last line of defence for VRM text that reaches an
 * error (WS1 F4); `why` is also capped at MAX_WHY_LENGTH. Secrets are replaced with `redact`
 * before any cut, so a cut can never leave a partial secret behind.
 */
export function errorResult(toolName: string, raw: ToolErrorPayload, redact: (text: string) => string): CallToolResult {
  const sanitised = sanitizeRedacted(compact({ ...raw }), redact);
  const payload =
    sanitised.why === undefined
      ? sanitised
      : { ...sanitised, why: sanitizeRedacted(sanitised.why, redact, { maxLength: MAX_WHY_LENGTH }) };
  const retry = payload.retryable
    ? `yes${payload.retryAfterSeconds === undefined ? "" : `, after ${payload.retryAfterSeconds} s`}`
    : "no";
  const lines = [
    `${toolName} failed: ${payload.message}.`,
    ...(payload.why === undefined ? [] : [`Why: ${payload.why}.`]),
    `Retryable: ${retry}.`,
    `Hint: ${payload.hint}`,
    ...(payload.nextTool === undefined ? [] : [`Next tool: ${payload.nextTool}.`])
  ];
  return {
    isError: true,
    content: [
      { type: "text", text: lines.join("\n") },
      { type: "text", text: JSON.stringify({ error: payload }) }
    ]
  };
}

/** The structured error of an errorResult (its JSON text block), or undefined for any other result. */
export function toolErrorOf(result: CallToolResult): ToolErrorPayload | undefined {
  if (result.isError !== true) return undefined;
  for (const block of result.content) {
    if (block.type !== "text" || !block.text.startsWith('{"error":')) continue;
    return (JSON.parse(block.text) as { error: ToolErrorPayload }).error;
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Host: queue, select, register
// ---------------------------------------------------------------------------------------------

export interface ToolDeps {
  readonly config: ToolConfig;
  readonly vrm: VrmClient;
  readonly logger: Logger;
  readonly now?: () => number;
  /** The write tier, when VRM_WRITE is on. Only the write gate reads it (ADR-012). */
  readonly write?: WriteDeps | undefined;
}

export interface ToolHost {
  readonly server: McpServer;
  readonly deps: ToolDeps;
  readonly queued: AnyVrmToolDef[];
  /** Names handed to the SDK, set by finalizeTools. */
  enabled: ReadonlySet<string> | undefined;
}

export function createToolHost(server: McpServer, deps: ToolDeps): ToolHost {
  return { server, deps, queued: [], enabled: undefined };
}

/** The only way to add a tool. Throws ToolDefinitionError listing every problem. */
export function registerVrmTool<I extends z.ZodObject, O extends z.ZodObject>(
  host: ToolHost,
  def: VrmToolDef<I, O>
): void {
  if (host.enabled !== undefined) throw new ToolDefinitionError(`${def.name}: tools are already finalized`);
  const problems = validateToolDefinition(def);
  if (host.queued.some((queued) => queued.name === def.name)) problems.push(`${def.name}: duplicate tool name`);
  if (problems.length > 0) throw new ToolDefinitionError(problems.join("; "));
  host.queued.push(def);
}

/** Selects the enabled tools, sorts them deterministically and registers them with the SDK. */
export function finalizeTools(host: ToolHost, selection: Selection): string[] {
  const selected = selectTools(
    host.queued.map((def) => ({ ...def, annotations: effectiveAnnotations(def) })),
    selection
  );
  host.enabled = new Set(selected.map((def) => def.name));
  for (const def of selected) {
    host.server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: portableSchema(def.input),
        outputSchema: portableSchema(resultSchema(def.output), { openObjects: true }),
        annotations: def.annotations
      },
      (args: unknown, ctx) => callTool(host, def, args, ctx)
    );
  }
  return selected.map((def) => def.name);
}

function nextToolFor(host: ToolHost, def: AnyVrmToolDef, code: ToolErrorCode): string | undefined {
  const candidate = def.errorHints?.[code]?.nextTool ?? DEFAULT_NEXT_TOOL[code];
  return candidate !== undefined && candidate !== def.name && host.enabled?.has(candidate) === true
    ? candidate
    : undefined;
}

function toPayload(host: ToolHost, def: AnyVrmToolDef, error: unknown): ToolErrorPayload {
  if (isVrmError(error)) {
    return {
      code: error.code,
      message: error.what,
      ...(error.why === undefined ? {} : { why: error.why }),
      ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
      retryable: error.retryable,
      ...(error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: error.retryAfterSeconds }),
      hint: def.errorHints?.[error.code]?.hint ?? error.hint,
      ...(error.vrmErrorCode === undefined ? {} : { vrmErrorCode: error.vrmErrorCode }),
      ...optionalNextTool(nextToolFor(host, def, error.code))
    };
  }
  return {
    code: "internal",
    message: "Internal error in this MCP server",
    why: error instanceof Error ? error.message : String(error),
    retryable: false,
    hint: "This is a bug in the server, not in VRM. Report it with the tool name and arguments."
  };
}

const optionalNextTool = (nextTool: string | undefined) => (nextTool === undefined ? {} : { nextTool });

/** Replaces known secrets in every string of a JSON-like value, keys included. */
function redactDeep(value: unknown, logger: Pick<Logger, "redactSecrets">): unknown {
  if (typeof value === "string") return logger.redactSecrets(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((item: unknown) => redactDeep(item, logger));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [logger.redactSecrets(key), redactDeep(item, logger)])
  );
}

/**
 * A text block with secrets replaced. JSON text is parsed, redacted value by value and serialised
 * again: a secret containing `"` or `\` appears escaped in JSON text, where a plain search for it
 * would miss it (release review WS1 F5).
 */
function redactText(text: string, logger: Pick<Logger, "redactSecrets">): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return logger.redactSecrets(text);
  }
  return JSON.stringify(redactDeep(parsed, logger));
}

/**
 * Last line of defence for "no token in any result": replaces every secret the logger knows (the
 * configured token, the demo session token, a per-client HTTP credential) in the text blocks and
 * structuredContent, on the values before they are serialised. Attached files are passed through
 * untouched; they are opaque bytes.
 */
export function redactResult(result: CallToolResult, logger: Pick<Logger, "redactSecrets">): CallToolResult {
  const content = result.content.map((block) =>
    block.type === "text" ? { ...block, text: redactText(block.text, logger) } : block
  );
  return {
    ...result,
    content,
    ...(result.structuredContent === undefined
      ? {}
      : { structuredContent: redactDeep(result.structuredContent, logger) })
  };
}

/** What one call hands the registry: the SDK request context, narrowed to what runTool reads. */
export interface CallSource {
  readonly request: ProgressSource & { readonly signal: AbortSignal | undefined };
  readonly interaction: Interaction;
}

async function callTool(
  host: ToolHost,
  def: AnyVrmToolDef,
  args: unknown,
  ctx: ServerContext
): Promise<CallToolResult | InputRequiredResult> {
  const result = await runTool(host, def, args, {
    request: ctx.mcpReq,
    interaction: interactionOf(host.server, ctx)
  });
  return isInputRequiredResult(result) ? result : redactResult(result, host.deps.logger);
}

async function runTool(
  host: ToolHost,
  def: AnyVrmToolDef,
  args: unknown,
  source: CallSource
): Promise<CallToolResult | InputRequiredResult> {
  const { deps } = host;
  const { request } = source;
  const redact = (text: string) => deps.logger.redactSecrets(text);
  const now = deps.now ?? (() => Date.now());
  const { signal } = request;
  const progress = progressReporter(request, { now, logger: deps.logger });
  const vrm = new RecordingVrmClient(deps.vrm);
  try {
    const result = await def.handler(args as never, {
      vrm,
      config: deps.config,
      logger: deps.logger,
      signal,
      now,
      interaction: source.interaction,
      ...(progress === undefined ? {} : { progress })
    });
    if (isInputRequiredResult(result)) return result;
    const { value: raw, attachments } = splitAttachments(result);
    const parsed = def.output.safeParse(raw);
    if (!parsed.success) {
      throw new Error(
        `output does not match the declared schema: ${z.prettifyError(parsed.error).replace(/\n/g, " ")}`
      );
    }
    const provenance = vrm.provenance();
    const structured = {
      data: sanitizeRedacted(parsed.data, redact),
      meta: {
        demo: deps.vrm.demo,
        asOf: new Date(provenance.asOf ?? now()).toISOString(),
        stale: provenance.stale,
        cached: provenance.cached
      }
    };
    const text = JSON.stringify(structured);
    const fileBytes = attachments.reduce((sum, attachment) => sum + base64Length(attachment.bytes.byteLength), 0);
    const bytes = new TextEncoder().encode(text).byteLength + fileBytes;
    if (bytes > deps.config.maxOutputBytes) {
      const files =
        attachments.length === 0 ? "" : ` (${fileBytes} of them in ${attachments.length} attached file(s), base64)`;
      return errorResult(
        def.name,
        {
          code: "output_too_large",
          message: `The result is ${bytes} bytes${files}, over the ${deps.config.maxOutputBytes} byte output budget`,
          retryable: false,
          hint:
            def.errorHints?.output_too_large?.hint ??
            "Ask for less: a shorter time range, fewer attribute codes or a summary. The operator can raise VRM_MAX_OUTPUT_BYTES."
        },
        redact
      );
    }
    return { content: [{ type: "text", text }, ...attachments.map(toResourceBlock)], structuredContent: structured };
  } catch (error) {
    const payload = toPayload(host, def, error);
    const fields = { tool: def.name, code: payload.code, ...(payload.why === undefined ? {} : { why: payload.why }) };
    if (payload.code === "internal") deps.logger.error("tool call failed", fields);
    else deps.logger.warn("tool call failed", fields);
    return errorResult(def.name, payload, redact);
  }
}
