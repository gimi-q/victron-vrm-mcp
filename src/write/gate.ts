/**
 * The write gate (ADR-012). Every write tool is a WriteToolDef: it can read state and describe a
 * change as data, but it cannot send anything. registerWriteTool wraps it into a registry tool
 * whose handler is runGate, the only code that holds the VrmWriter. For every call:
 *
 *  1. the input is validated (zod, by the SDK) and the site must be in VRM_WRITE_SITES;
 *  2. the current state is read fresh from VRM (never from the cache);
 *  3. the change is planned and summarised by this server from validated values and sanitised
 *     VRM names, never from text the model wrote;
 *  4. a human approves it through elicitation (or the host's prompt with VRM_WRITE_APPROVAL=host);
 *  5. the write is sent once, never retried, within the hourly budget;
 *  6. the state is read back and compared with the plan;
 *  7. one audit line records the outcome, and the result carries before, after and verified.
 *
 * Decline, cancel, a lapsed or malformed answer, and any error before step 5 write nothing.
 * dry_run stops after step 3.
 */
import { inputRequired, inputResponse } from "@modelcontextprotocol/server";
import * as z from "zod";
import { registerVrmTool } from "../registry.js";
import { DEFAULT_MAX_LENGTH, sanitizeText } from "../sanitize.js";
import { VrmError, isVrmError } from "../vrm/errors.js";
import { listInstallations, resolveIdUser } from "../vrm/endpoints/users.js";
import {
  APPROVAL_KEY,
  APPROVAL_TIMEOUT_MS,
  approvalRequest,
  checkState,
  decide,
  digest,
  mintState,
  newNonce
} from "./approval.js";
import { budgetWait, takeBudget } from "./state.js";
import type { ToolConfig, ToolContext, ToolHost } from "../registry.js";
import type { VrmClient, VrmRequest, VrmResponse } from "../vrm/http.js";
import type { WriteRouteId } from "../vrm/routes.js";
import type { AuditEntry, AuditOutcome } from "./audit.js";
import type { Decision } from "./approval.js";
import type { WriteDeps } from "./state.js";
import type { InputRequiredResult } from "@modelcontextprotocol/server";

/** Ends every write tool description; "hour" also satisfies the units-or-limits lint. */
export const APPROVAL_NOTE =
  "A human approves the exact change first; dry_run previews it. Writes are limited per hour.";

export type Scalar = string | number | boolean | null;
export type Values = Readonly<Record<string, Scalar>>;

export interface FieldInfo {
  /** Plain-language name shown to the human. */
  readonly label: string;
  /** Unit appended to numbers in the summary (kW, s, ...). */
  readonly unit?: string;
}

export interface WritePlan {
  /** One sentence, e.g. 'Add the user tag "Roof" to this site'. Built from validated values only. */
  readonly action: string;
  /** The values the changed fields will have. Fields equal to their current value are not changes. */
  readonly desired: Values;
  readonly request: { readonly route: WriteRouteId; readonly body?: unknown };
  /** What the change does to the system; required wording for high-risk tools. */
  readonly effects?: readonly string[];
}

export type Risk = "normal" | "high";

export interface WriteToolDef<I extends z.ZodObject = z.ZodObject, S = unknown> {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly destructive: boolean;
  readonly idempotent: boolean;
  readonly risk: Risk;
  /** Strict input with idSite; the gate adds dry_run. */
  readonly input: I;
  /** The read tool that shows the same state, named when a result should be checked by hand. */
  readonly readTool: string;
  readonly fields: Readonly<Record<string, FieldInfo>>;
  /** Reads the state this tool changes. The client is fresh: never served from the cache. */
  read(args: z.output<I>, vrm: VrmClient, signal: AbortSignal | undefined): Promise<S>;
  /** The current values of the fields this tool may change. */
  observe(args: z.output<I>, state: S): Values;
  /** The change to make. Throws a VrmError when it cannot be made (missing rule, wrong type...). */
  plan(args: z.output<I>, state: S, current: Values, config: ToolConfig): WritePlan;
  /**
   * Whether the read-back shows the change. Default: every changed field now has its desired value.
   * null: VRM offers no way to read it back.
   */
  verify?(before: Values, after: Values, plan: WritePlan): boolean | null;
}

export type Outcome = "applied" | "dry_run" | "no_change" | "declined" | "cancelled" | "timed_out" | "not_approved";

const ScalarDto = z.union([z.string(), z.number(), z.boolean(), z.null()]);

/** Field meanings are in the server instructions (WRITE_INSTRUCTIONS), once instead of per tool. */
export const WriteResultDto = z.object({
  idSite: z.int(),
  site: z.string(),
  outcome: z.enum(["applied", "dry_run", "no_change", "declined", "cancelled", "timed_out", "not_approved"]),
  risk: z.enum(["normal", "high"]),
  approval: z.enum(["elicitation", "host", "none"]),
  summary: z.string(),
  changes: z.array(z.object({ field: z.string(), before: ScalarDto, after: ScalarDto, actual: ScalarDto })),
  effects: z.array(z.string()),
  verified: z.boolean().nullable(),
  message: z.string()
});
export type WriteResultDto = z.infer<typeof WriteResultDto>;

const DryRunInput = z.boolean().default(false).describe("Preview only: nothing is asked or written");

/** Wraps a client so every read bypasses the cache: a write is planned and checked on live data. */
export class FreshClient implements VrmClient {
  constructor(private readonly inner: VrmClient) {}

  get demo(): boolean {
    return this.inner.demo;
  }

  request<T = unknown>(request: VrmRequest): Promise<VrmResponse<T>> {
    return this.inner.request<T>({ ...request, ttlMs: 0 });
  }

  getJson<S extends z.ZodType>(request: VrmRequest, schema: S): Promise<VrmResponse<z.output<S>>> {
    return this.inner.getJson({ ...request, ttlMs: 0 }, schema);
  }
}

// ---------------------------------------------------------------------------------------------
// Summary
// ---------------------------------------------------------------------------------------------

export interface Change {
  readonly field: string;
  readonly before: Scalar;
  readonly after: Scalar;
}

/** One value as the human reads it. */
/** Cap for VRM-sourced labels (site, alarm and device names) in a summary; never for written values. */
export const LABEL_MAX = 200;

export function showValue(value: Scalar, unit?: string, maxLength = LABEL_MAX): string {
  if (value === null) return "(not set)";
  if (typeof value === "boolean") return value ? "on" : "off";
  if (typeof value === "number") return unit === undefined ? String(value) : `${String(value)} ${unit}`;
  return JSON.stringify(sanitizeText(value, { maxLength }));
}

/**
 * A value that will be written, shown in full. Refused when sanitising would change it, so the
 * human never approves text that differs from what VRM receives.
 */
export function showWritten(value: Scalar, unit?: string): string {
  if (typeof value === "string" && sanitizeText(value, { maxLength: Number.POSITIVE_INFINITY }) !== value) {
    throw new VrmError("bad_request", {
      what: "A value to write cannot be shown as it is",
      why: "it contains invisible, control or reordering characters",
      hint: "Nothing was written. Send the value without those characters."
    });
  }
  return showValue(value, unit, Number.POSITIVE_INFINITY);
}

export function changesOf(current: Values, desired: Values): Change[] {
  return Object.entries(desired)
    .filter(([field, after]) => (current[field] ?? null) !== after)
    .map(([field, after]) => ({ field, before: current[field] ?? null, after }));
}

export function renderSummary(
  def: Pick<WriteToolDef, "fields" | "risk">,
  site: { readonly idSite: number; readonly name: string },
  plan: WritePlan,
  changes: readonly Change[]
): string {
  const lines = [
    ...(def.risk === "high" ? ["HIGH RISK: this changes how the system charges, discharges or uses the grid."] : []),
    `Site ${showValue(site.name)} (idSite ${site.idSite}): ${plan.action}.`,
    ...changes.map((change) => {
      const info = def.fields[change.field];
      return `- ${info?.label ?? change.field}: ${showValue(change.before, info?.unit, DEFAULT_MAX_LENGTH)} -> ${showWritten(change.after, info?.unit)}`;
    }),
    ...(plan.effects === undefined || plan.effects.length === 0
      ? []
      : ["Effects:", ...plan.effects.map((e) => `- ${e}`)]),
    "Approve to apply it. Declining or cancelling changes nothing."
  ];
  return lines.join("\n");
}

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

function writesDisabled(): VrmError {
  return new VrmError("approval_required", {
    what: "Write tools are disabled on this server",
    why: "VRM_WRITE is not on",
    hint: "Nothing was written. The operator enables writes with VRM_WRITE=1 and VRM_WRITE_SITES."
  });
}

function siteNotWritable(idSite: number): VrmError {
  return new VrmError("site_not_allowed", {
    what: "This site is not in VRM_WRITE_SITES",
    why: `site ${idSite} may be read but not changed by this server`,
    hint: "Nothing was written. The operator lists the sites this server may change in VRM_WRITE_SITES."
  });
}

function budgetSpent(waitSeconds: number, maxPerHour: number): VrmError {
  return new VrmError("rate_limited", {
    what: "The hourly write limit of this server is reached",
    why: `at most ${maxPerHour} writes per hour (VRM_WRITE_MAX_PER_HOUR)`,
    retryAfterSeconds: waitSeconds,
    vrmErrorCode: "write_budget",
    hint: "Nothing was written. Wait retryAfterSeconds, or ask the operator to raise VRM_WRITE_MAX_PER_HOUR."
  });
}

function cannotAsk(): VrmError {
  return new VrmError("approval_required", {
    why: "this client cannot show an approval request (it did not declare MCP elicitation for this connection)"
  });
}

function badApproval(why: string): VrmError {
  return new VrmError("approval_required", {
    what: "The approval could not be verified",
    why,
    hint: "Nothing was written. Call the tool again to get a new approval request."
  });
}

/** Codes where VRM answered before doing anything: the write certainly did not happen. */
const REFUSED = new Set([
  "auth",
  "forbidden",
  "not_found",
  "bad_request",
  "rate_limited",
  "api_error",
  "site_not_allowed",
  "deprecated"
]);

/** Restates a failed write so the model knows whether anything changed and does not retry blindly. */
export function writeFailure(error: VrmError, readTool: string): VrmError {
  const refused = REFUSED.has(error.code);
  return new VrmError(error.code, {
    what: refused ? `VRM refused the change: ${error.what}` : `VRM did not confirm the change: ${error.what}`,
    ...(error.why === undefined ? {} : { why: error.why }),
    ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }),
    ...(error.retryAfterSeconds === undefined ? {} : { retryAfterSeconds: error.retryAfterSeconds }),
    ...(error.vrmErrorCode === undefined ? {} : { vrmErrorCode: error.vrmErrorCode }),
    ...(error.route === undefined ? {} : { route: error.route }),
    retryable: false,
    hint: refused
      ? `Nothing was written. ${error.hint}`
      : `The change may or may not have been applied; it was not retried. Check with ${readTool} before asking again.`
  });
}

// ---------------------------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------------------------

interface Proposal {
  readonly site: { readonly idSite: number; readonly name: string };
  readonly current: Values;
  readonly plan: WritePlan;
  readonly changes: readonly Change[];
  readonly summary: string;
}

type GateArgs = { readonly idSite: number; readonly dry_run: boolean } & Record<string, unknown>;

async function siteOf(vrm: VrmClient, idSite: number, signal: AbortSignal | undefined) {
  const idUser = await resolveIdUser(vrm, undefined, signal);
  const record = (await listInstallations(vrm, { idUser, idSite }, signal)).data.records.find(
    (item) => item.idSite === idSite
  );
  if (record === undefined) {
    throw new VrmError("not_found", {
      what: "This token cannot see the site",
      why: `site ${idSite} is not in this user's installation list`
    });
  }
  return { idSite, name: record.name };
}

async function propose<S>(
  config: ToolConfig,
  def: WriteToolDef<z.ZodObject, S>,
  args: GateArgs,
  vrm: VrmClient,
  signal: AbortSignal | undefined
): Promise<Proposal> {
  const site = await siteOf(vrm, args.idSite, signal);
  const state = await def.read(args, vrm, signal);
  const current = def.observe(args, state);
  const plan = def.plan(args, state, current, config);
  const changes = changesOf(current, plan.desired);
  return { site, current, plan, changes, summary: renderSummary(def, site, plan, changes) };
}

/** What an approval vouches for: the exact request and the summary the human saw. */
const digestOf = (proposal: Proposal): Promise<string> =>
  digest({ request: proposal.plan.request, summary: proposal.summary });

type Approval =
  | { readonly kind: "ask"; readonly result: InputRequiredResult }
  | { readonly kind: "decided"; readonly decision: Decision | "timed_out" | "failed"; readonly reason?: string };

const isTimeout = (error: unknown): boolean =>
  error !== null && typeof error === "object" && (error as { code?: unknown }).code === "REQUEST_TIMEOUT";

async function approve<S>(
  write: WriteDeps,
  def: WriteToolDef<z.ZodObject, S>,
  args: GateArgs,
  proposal: Proposal,
  ctx: ToolContext
): Promise<Approval> {
  const { interaction } = ctx;
  if (!interaction.canElicit) throw cannotAsk();
  const timeoutMs = write.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS;
  if (!interaction.modern) {
    try {
      return {
        kind: "decided",
        decision: decide(await interaction.elicit(approvalRequest(proposal.summary), timeoutMs))
      };
    } catch (error) {
      if (isTimeout(error)) return { kind: "decided", decision: "timed_out" };
      return { kind: "decided", decision: "failed", reason: error instanceof Error ? error.message : String(error) };
    }
  }
  const planDigest = await digestOf(proposal);
  const answer = inputResponse(interaction.inputResponses, APPROVAL_KEY);
  if (answer.kind === "elicit") {
    const decision = decide(answer);
    if (decision !== "approved") return { kind: "decided", decision };
    const check = await checkState(write.runtime, interaction.requestState, ctx.now());
    if (!check.ok && check.why === "expired") return { kind: "decided", decision: "timed_out" };
    if (!check.ok) throw badApproval(`the approval's requestState is ${check.why}`);
    if (check.claims.tool !== def.name || check.claims.args !== (await digest(args))) {
      throw badApproval("the approval was given for a different call");
    }
    if (check.claims.plan === planDigest) return { kind: "decided", decision: "approved" };
  }
  const requestState = await mintState(write.runtime, {
    tool: def.name,
    args: await digest(args),
    plan: planDigest,
    exp: ctx.now() + timeoutMs,
    nonce: newNonce()
  });
  const message =
    answer.kind === "elicit"
      ? `The site changed since you were asked. Please review again.\n${proposal.summary}`
      : proposal.summary;
  return {
    kind: "ask",
    result: inputRequired({
      inputRequests: { [APPROVAL_KEY]: inputRequired.elicit(approvalRequest(message)) },
      requestState
    })
  };
}

const OUTCOME_OF: Readonly<
  Record<Exclude<Decision, "approved"> | "timed_out" | "failed", Exclude<Outcome, "applied" | "dry_run" | "no_change">>
> = {
  declined: "declined",
  cancelled: "cancelled",
  malformed: "not_approved",
  timed_out: "timed_out",
  failed: "not_approved"
};

const MESSAGES: Readonly<Record<Outcome, string>> = {
  applied: "The change was sent to VRM once and read back.",
  dry_run: "Preview only. Nothing was asked or written; call again without dry_run to apply it.",
  no_change: "VRM already has these values. Nothing was asked or written.",
  declined: "The human declined. Nothing was written; do not retry unless they ask for it.",
  cancelled: "The human cancelled the approval. Nothing was written.",
  timed_out: "The approval request lapsed without an answer. Nothing was written.",
  not_approved: "The approval answer was not a clear yes. Nothing was written."
};

export async function runGate<S>(
  host: ToolHost,
  def: WriteToolDef<z.ZodObject, S>,
  args: GateArgs,
  ctx: ToolContext
): Promise<WriteResultDto | InputRequiredResult> {
  const write = host.deps.write;
  if (write?.config.enabled !== true) throw writesDisabled();
  const { config } = write;
  if (!config.sites.includes(args.idSite)) throw siteNotWritable(args.idSite);
  if (!args.dry_run) {
    const wait = budgetWait(write.runtime, ctx.now(), config.maxPerHour);
    if (wait > 0) throw budgetSpent(wait, config.maxPerHour);
  }
  const vrm = new FreshClient(ctx.vrm);
  const proposal = await propose(ctx.config, def, args, vrm, ctx.signal);
  const { site, plan, changes, summary } = proposal;
  const result = (
    outcome: Outcome,
    approval: WriteResultDto["approval"],
    extra: Partial<WriteResultDto> = {}
  ): WriteResultDto => ({
    idSite: site.idSite,
    site: site.name,
    outcome,
    risk: def.risk,
    approval,
    summary,
    changes: changes.map((change) => ({ ...change, actual: null })),
    effects: [...(plan.effects ?? [])],
    verified: null,
    message: MESSAGES[outcome],
    ...extra
  });
  if (changes.length === 0) return result("no_change", "none");
  if (args.dry_run) return result("dry_run", "none");

  const audit = (outcome: AuditOutcome, extra: Partial<AuditEntry> = {}) => {
    write.audit.record({
      tool: def.name,
      idSite: site.idSite,
      outcome,
      approval: config.approval,
      changes,
      verified: null,
      ...extra
    });
  };
  if (config.approval === "elicitation") {
    let approval: Approval;
    try {
      approval = await approve(write, def, args, proposal, ctx);
    } catch (error) {
      audit("refused", { reason: error instanceof Error ? error.message : String(error) });
      throw error;
    }
    if (approval.kind === "ask") return approval.result;
    if (approval.decision !== "approved") {
      const outcome = OUTCOME_OF[approval.decision];
      audit(outcome, approval.reason === undefined ? {} : { reason: approval.reason });
      return result(outcome, "elicitation");
    }
    // A legacy answer arrives in the same call, possibly minutes later: re-plan on fresh state and
    // write only what was approved (modern answers are re-planned and digest-checked in approve()).
    if (!ctx.interaction.modern) {
      try {
        const fresh = await propose(ctx.config, def, args, vrm, ctx.signal);
        if ((await digestOf(fresh)) !== (await digestOf(proposal))) {
          throw badApproval("the site changed while the approval was open, so the approved change is out of date");
        }
      } catch (error) {
        audit("refused", { reason: error instanceof Error ? error.message : String(error) });
        throw error;
      }
    }
  }

  if (!takeBudget(write.runtime, ctx.now(), config.maxPerHour)) {
    audit("refused", { reason: "hourly write limit reached" });
    throw budgetSpent(budgetWait(write.runtime, ctx.now(), config.maxPerHour), config.maxPerHour);
  }
  try {
    // The core honours the signal only until the request is handed to fetch: a cancel while waiting
    // for a rate-limit slot sends nothing; a write already sent runs to VRM's answer.
    await write.writer.executeWrite({
      route: plan.request.route,
      idSite: site.idSite,
      body: plan.request.body,
      signal: ctx.signal
    });
  } catch (thrown) {
    if (isVrmError(thrown) && thrown.code === "cancelled") {
      audit("cancelled", { code: thrown.code, reason: thrown.message });
      throw thrown;
    }
    const error = isVrmError(thrown)
      ? thrown
      : new VrmError("network", {
          what: "The write was interrupted",
          why: thrown instanceof Error ? thrown.message : String(thrown),
          route: plan.request.route
        });
    audit("failed", { code: error.code, ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }) });
    throw writeFailure(error, def.readTool);
  }

  let after: Values | undefined;
  try {
    after = def.observe(args, await def.read(args, vrm, ctx.signal));
  } catch (error) {
    ctx.logger.warn("write read-back failed", {
      tool: def.name,
      why: error instanceof Error ? error.message : String(error)
    });
  }
  const verified =
    after === undefined
      ? false
      : def.verify === undefined
        ? changes.every((change) => (after[change.field] ?? null) === change.after)
        : def.verify(proposal.current, after, plan);
  audit("applied", { verified });
  const unverified = `Check with ${def.readTool}; do not resend it blindly.`;
  return result("applied", config.approval, {
    changes: changes.map((change) => ({ ...change, actual: after?.[change.field] ?? null })),
    verified,
    message:
      after === undefined
        ? `VRM accepted the change, but reading it back failed, so it is unverified. ${unverified}`
        : verified === false
          ? `VRM accepted the change, but the read-back does not show it (unverified). ${unverified}`
          : verified === null
            ? "VRM accepted the change. VRM offers no way to read this value back, so it is not verified."
            : MESSAGES.applied
  });
}

/** Registers a write tool: the definition plus dry_run, run through the gate. */
export function registerWriteTool<I extends z.ZodObject, S>(host: ToolHost, def: WriteToolDef<I, S>): void {
  registerVrmTool(host, {
    name: def.name,
    title: def.title,
    description: def.description,
    toolset: "write",
    annotations: {
      readOnlyHint: false,
      destructiveHint: def.destructive,
      idempotentHint: def.idempotent,
      openWorldHint: true
    },
    input: def.input.extend({ dry_run: DryRunInput }),
    output: WriteResultDto,
    errorHints: {
      forbidden: { hint: "Changing this needs admin or full-control rights on the site. Nothing was written." }
    },
    handler: (args, ctx) => runGate(host, def as unknown as WriteToolDef<z.ZodObject, S>, args as GateArgs, ctx)
  });
}
