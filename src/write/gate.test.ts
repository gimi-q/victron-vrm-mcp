/**
 * The write gate in isolation (ADR-012): runGate with a fake host, client, writer and human, so
 * every branch of the approval and write sequence is pinned without the MCP transport. The same
 * paths run end to end in src/tools/write.test.ts and test/write-dual-era.test.ts.
 */
import { isInputRequiredResult } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import type { Mock } from "vitest";
import * as z from "zod";
import { parseConfig } from "../config.js";
import { createLogger } from "../log.js";
import { VrmError } from "../vrm/errors.js";
import { APPROVAL_KEY, checkState, digest, mintState } from "./approval.js";
import {
  APPROVAL_NOTE,
  FreshClient,
  LABEL_MAX,
  changesOf,
  renderSummary,
  runGate,
  showValue,
  showWritten,
  writeFailure
} from "./gate.js";
import { createWriteRuntime } from "./state.js";
import type { Interaction } from "../interaction.js";
import type { ToolContext, ToolHost } from "../registry.js";
import type { VrmClient, VrmRequest, VrmResponse } from "../vrm/http.js";
import type { AuditEntry } from "./audit.js";
import type { Scalar, WriteToolDef } from "./gate.js";
import type { WriteRuntime } from "./state.js";
import type { InputRequiredResult } from "@modelcontextprotocol/server";

const SITE = 1;
const TOOL_CONFIG = { maxOutputBytes: 100_000, exposePii: false, locationPrecision: "none" } as const;

/** A VrmClient that knows the account and one site, and records every request. */
class FakeClient implements VrmClient {
  readonly demo = false;
  readonly requests: VrmRequest[] = [];
  sites = [{ idSite: SITE, name: "Home" }];

  request<T>(request: VrmRequest): Promise<VrmResponse<T>> {
    this.requests.push(request);
    const data =
      request.route === "users.me"
        ? { success: true, user: { id: 22, name: "Me" } }
        : { success: true, records: this.sites };
    return Promise.resolve({
      route: request.route,
      status: 200,
      contentType: "application/json",
      data: data as T,
      asOf: 0,
      cached: false,
      stale: false,
      bytes: 1
    });
  }

  async getJson<S extends z.ZodType>(request: VrmRequest, schema: S): Promise<VrmResponse<z.output<S>>> {
    const response = await this.request(request);
    return { ...response, data: schema.parse(response.data) };
  }
}

interface Rig {
  readonly host: ToolHost;
  readonly ctx: ToolContext;
  readonly vrm: FakeClient;
  readonly runtime: WriteRuntime;
  readonly audits: AuditEntry[];
  readonly logs: string[];
  readonly executeWrite: Mock<(request: { body: { value: string } }) => Promise<unknown>>;
  readonly state: { value: Scalar; failRead: unknown };
  readonly clock: { now: number };
  readonly interaction: { -readonly [K in keyof Interaction]: Interaction[K] };
}

const Input = z.strictObject({ idSite: z.int(), value: z.string() });

function probe(overrides: Partial<WriteToolDef<typeof Input, Scalar>> = {}, rig?: () => Rig) {
  const def: WriteToolDef<typeof Input, Scalar> = {
    name: "vrm_set_probe",
    title: "Set probe",
    description: `Set the probe value. ${APPROVAL_NOTE}`,
    destructive: true,
    idempotent: true,
    risk: "normal",
    input: Input,
    readTool: "vrm_get_probe",
    fields: { value: { label: "Value" } },
    read: async () => {
      await Promise.resolve();
      const failRead = rig?.().state.failRead;
      // eslint-disable-next-line @typescript-eslint/only-throw-error -- a non-Error is thrown on purpose to cover the gate's text fallback
      if (failRead !== undefined) throw failRead;
      return rig?.().state.value ?? null;
    },
    observe: (_args, state) => ({ value: state }),
    plan: (args) => ({
      action: `set it to ${showValue(args.value)}`,
      desired: { value: args.value },
      request: { route: "write.favorite", body: { value: args.value } }
    }),
    ...overrides
  };
  return def;
}

function setup(env: Record<string, string> = {}, interaction: Partial<Interaction> = {}): Rig {
  const { config } = parseConfig({ VRM_WRITE: "1", VRM_WRITE_SITES: String(SITE), ...env });
  const audits: AuditEntry[] = [];
  const logs: string[] = [];
  const runtime = createWriteRuntime();
  const state = { value: "old" as Scalar, failRead: undefined as unknown };
  const clock = { now: 1_000_000 };
  const vrm = new FakeClient();
  const logger = createLogger({ level: "debug", sink: (line) => logs.push(line) });
  const executeWrite = vi.fn((request: { body: { value: string } }) => {
    state.value = request.body.value;
    return Promise.resolve({});
  });
  const fullInteraction = {
    modern: false,
    canElicit: true,
    inputResponses: undefined,
    requestState: undefined,
    elicit: vi.fn(() => Promise.resolve({ action: "accept" as const, content: { approve: true } })),
    ...interaction
  };
  const host = {
    server: undefined as never,
    queued: [],
    enabled: undefined,
    deps: {
      config: TOOL_CONFIG,
      vrm,
      logger,
      write: {
        config: config.write,
        writer: { executeWrite },
        runtime,
        audit: { record: (entry: AuditEntry) => audits.push(entry) },
        approvalTimeoutMs: 60_000
      }
    }
  } as unknown as ToolHost;
  const ctx: ToolContext = {
    vrm,
    config: TOOL_CONFIG,
    logger,
    signal: undefined,
    now: () => clock.now,
    interaction: fullInteraction
  };
  return { host, ctx, vrm, runtime, audits, logs, executeWrite, state, clock, interaction: fullInteraction };
}

const args = (value = "new", dryRun = false) => ({ idSite: SITE, value, dry_run: dryRun });

async function run(rig: Rig, def = probe({}, () => rig), callArgs = args()) {
  return runGate(rig.host, def, callArgs, rig.ctx);
}

async function failure(promise: Promise<unknown>): Promise<VrmError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(VrmError);
    return error as VrmError;
  }
  return expect.unreachable("expected a VrmError");
}

describe("showValue", () => {
  it.each([
    [null, undefined, "(not set)"],
    [true, undefined, "on"],
    [false, "kW", "off"],
    [12.5, undefined, "12.5"],
    [0, "kW", "0 kW"],
    ["Home", undefined, '"Home"'],
    ['say "hi"\n', undefined, '"say \\"hi\\"\\n"'],
    ["a\u202Eb", undefined, '"ab"']
  ] as const)("%j (%s) reads %s", (value, unit, text) => {
    expect(showValue(value, unit)).toBe(text);
  });

  it("cuts long text to 200 characters", () => {
    expect(showValue("x".repeat(300))).toBe(JSON.stringify(`${"x".repeat(199)}\u2026`));
  });
});

describe("showWritten", () => {
  it("shows a value to write in full, however long", () => {
    expect(LABEL_MAX).toBe(200);
    const long = "n".repeat(3000);
    expect(showWritten(long)).toBe(JSON.stringify(long));
    expect(showWritten("line 1\n\tline 2")).toBe('"line 1\\n\\tline 2"');
    expect(showWritten(5, "kW")).toBe("5 kW");
    expect(showWritten(null)).toBe("(not set)");
    expect(showWritten(true)).toBe("on");
  });

  it("refuses a value that sanitising would change, so what is approved is what is written", () => {
    for (const bad of ["a\u202Eb", "a\u200Bb", "a\u0007b"]) {
      expect(() => showWritten(bad)).toThrow(VrmError);
    }
    try {
      showWritten("a\u202Eb");
    } catch (error) {
      expect(error).toMatchObject({
        code: "bad_request",
        what: "A value to write cannot be shown as it is",
        why: "it contains invisible, control or reordering characters",
        hint: "Nothing was written. Send the value without those characters."
      });
    }
  });
});

describe("changesOf", () => {
  it("keeps only the fields whose value changes, treating a missing current value as null", () => {
    expect(changesOf({ a: 1, b: "x", c: null }, { a: 1, b: "y", c: null, d: null, e: false })).toEqual([
      { field: "b", before: "x", after: "y" },
      { field: "e", before: null, after: false }
    ]);
  });
});

describe("renderSummary", () => {
  const plan = { action: "do it", desired: {}, request: { route: "write.favorite" as const } };

  it("names the site, the action, each change with its label and unit, and how to approve", () => {
    expect(
      renderSummary(
        { risk: "normal", fields: { power: { label: "Max power", unit: "kW" } } },
        { idSite: 5, name: "Barn" },
        plan,
        [
          { field: "power", before: 1, after: 2 },
          { field: "other", before: null, after: "x" }
        ]
      )
    ).toBe(
      'Site "Barn" (idSite 5): do it.\n- Max power: 1 kW -> 2 kW\n- other: (not set) -> "x"\nApprove to apply it. Declining or cancelling changes nothing.'
    );
  });

  it("shows the value to write in full and caps only the current VRM value", () => {
    const after = "a".repeat(2500);
    const before = "b".repeat(2500);
    const text = renderSummary({ risk: "normal", fields: {} }, { idSite: 5, name: "x".repeat(300) }, plan, [
      { field: "notes", before, after }
    ]);
    expect(text).toContain(`-> ${JSON.stringify(after)}`);
    expect(text).toContain(`- notes: ${JSON.stringify(`${"b".repeat(1999)}\u2026`)} ->`);
    expect(text).toContain(`Site ${JSON.stringify(`${"x".repeat(199)}\u2026`)} (idSite 5)`);
  });

  it("leads with a warning for high-risk tools and lists the effects", () => {
    expect(
      renderSummary({ risk: "high", fields: {} }, { idSite: 5, name: "Barn" }, { ...plan, effects: ["A.", "B."] }, [])
    ).toBe(
      'HIGH RISK: this changes how the system charges, discharges or uses the grid.\nSite "Barn" (idSite 5): do it.\nEffects:\n- A.\n- B.\nApprove to apply it. Declining or cancelling changes nothing.'
    );
    expect(
      renderSummary({ risk: "normal", fields: {} }, { idSite: 5, name: "B" }, { ...plan, effects: [] }, [])
    ).not.toContain("Effects");
  });
});

describe("writeFailure", () => {
  it.each([
    "auth",
    "forbidden",
    "not_found",
    "bad_request",
    "rate_limited",
    "api_error",
    "site_not_allowed",
    "deprecated"
  ] as const)("%s: VRM refused, nothing was written", (code) => {
    const restated = writeFailure(new VrmError(code, { why: "w", httpStatus: 400 }), "vrm_get_x");
    expect(restated.code).toBe(code);
    expect(restated.what).toMatch(/^VRM refused the change: /);
    expect(restated.hint).toMatch(/^Nothing was written\. /);
    expect(restated.retryable).toBe(false);
    expect(restated.why).toBe("w");
    expect(restated.httpStatus).toBe(400);
  });

  it.each(["upstream_unavailable", "timeout", "network", "invalid_response"] as const)(
    "%s: the outcome is unknown and the read tool is named",
    (code) => {
      const restated = writeFailure(new VrmError(code), "vrm_get_x");
      expect(restated.what).toMatch(/^VRM did not confirm the change: /);
      expect(restated.hint).toBe(
        "The change may or may not have been applied; it was not retried. Check with vrm_get_x before asking again."
      );
      expect(restated.retryable).toBe(false);
      expect(restated.why).toBeUndefined();
      expect(restated.httpStatus).toBeUndefined();
      expect(restated.retryAfterSeconds).toBeUndefined();
      expect(restated.vrmErrorCode).toBeUndefined();
      expect(restated.route).toBeUndefined();
    }
  );

  it("keeps Retry-After, VRM's error code and the route", () => {
    const restated = writeFailure(
      new VrmError("rate_limited", { retryAfterSeconds: 9, vrmErrorCode: "too_many", route: "write.favorite" }),
      "vrm_get_x"
    );
    expect(restated).toMatchObject({ retryAfterSeconds: 9, vrmErrorCode: "too_many", route: "write.favorite" });
  });
});

describe("FreshClient", () => {
  it("asks for every read with caching off and passes demo through", async () => {
    const inner = new FakeClient();
    const fresh = new FreshClient(inner);
    expect(fresh.demo).toBe(false);
    await fresh.request({ route: "users.me", ttlMs: 60_000 });
    await fresh.getJson({ route: "users.me" }, z.object({ success: z.literal(true) }));
    expect(inner.requests.map((request) => request.ttlMs)).toEqual([0, 0]);
  });
});

describe("runGate refuses before reading anything", () => {
  it("when the write tier is off or missing", async () => {
    for (const rig of [setup({ VRM_WRITE: "0", VRM_WRITE_SITES: "" })]) {
      const error = await failure(run(rig));
      expect(error).toMatchObject({ code: "approval_required", what: "Write tools are disabled on this server" });
      expect(error.why).toBe("VRM_WRITE is not on");
    }
    const rig = setup();
    const { write: _write, ...deps } = rig.host.deps;
    const error = await failure(runGate({ ...rig.host, deps }, probe(), args(), rig.ctx));
    expect(error.code).toBe("approval_required");
    expect(rig.vrm.requests).toEqual([]);
  });

  it("for a site outside VRM_WRITE_SITES", async () => {
    const rig = setup();
    const error = await failure(run(rig, undefined, { ...args(), idSite: 2 }));
    expect(error).toMatchObject({ code: "site_not_allowed", what: "This site is not in VRM_WRITE_SITES" });
    expect(rig.vrm.requests).toEqual([]);
  });

  it("when the hourly budget is spent, unless it is a dry run", async () => {
    const rig = setup({ VRM_WRITE_MAX_PER_HOUR: "1" });
    rig.runtime.sent.push(rig.clock.now - 1_000);
    const error = await failure(run(rig));
    expect(error).toMatchObject({ code: "rate_limited", retryAfterSeconds: 3599, vrmErrorCode: "write_budget" });
    expect(error.hint).toBe(
      "Nothing was written. Wait retryAfterSeconds, or ask the operator to raise VRM_WRITE_MAX_PER_HOUR."
    );
    expect(rig.vrm.requests).toEqual([]);
    expect(await run(rig, undefined, args("new", true))).toMatchObject({ outcome: "dry_run" });
  });

  it("when the token cannot see the site", async () => {
    const rig = setup();
    rig.vrm.sites = [{ idSite: 3, name: "Other" }];
    const error = await failure(run(rig));
    expect(error).toMatchObject({
      code: "not_found",
      what: "This token cannot see the site",
      why: "site 1 is not in this user's installation list"
    });
  });
});

describe("runGate without approval", () => {
  it("reports no change without asking", async () => {
    const rig = setup();
    expect(await run(rig, undefined, args("old"))).toMatchObject({
      outcome: "no_change",
      approval: "none",
      changes: [],
      message: "VRM already has these values. Nothing was asked or written."
    });
    expect(rig.interaction.elicit).not.toHaveBeenCalled();
    expect(rig.audits).toEqual([]);
  });

  it("previews a dry run with fresh reads and the full summary", async () => {
    const rig = setup();
    const def = probe(
      { plan: (a) => ({ ...probe().plan(a, null, {}, TOOL_CONFIG), effects: ["It changes."] }) },
      () => rig
    );
    expect(await run(rig, def, args("new", true))).toEqual({
      idSite: SITE,
      site: "Home",
      outcome: "dry_run",
      risk: "normal",
      approval: "none",
      summary:
        'Site "Home" (idSite 1): set it to "new".\n- Value: "old" -> "new"\nEffects:\n- It changes.\nApprove to apply it. Declining or cancelling changes nothing.',
      changes: [{ field: "value", before: "old", after: "new", actual: null }],
      effects: ["It changes."],
      verified: null,
      message: "Preview only. Nothing was asked or written; call again without dry_run to apply it."
    });
    expect(rig.vrm.requests.every((request) => request.ttlMs === 0)).toBe(true);
    expect(rig.executeWrite).not.toHaveBeenCalled();
  });

  it("with VRM_WRITE_APPROVAL=host writes once, reads back and audits, without asking", async () => {
    const rig = setup({ VRM_WRITE_APPROVAL: "host" }, { canElicit: false });
    expect(await run(rig)).toMatchObject({
      outcome: "applied",
      approval: "host",
      verified: true,
      changes: [{ field: "value", before: "old", after: "new", actual: "new" }],
      message: "The change was sent to VRM once and read back."
    });
    expect(rig.executeWrite).toHaveBeenCalledTimes(1);
    expect(rig.executeWrite).toHaveBeenCalledWith({
      route: "write.favorite",
      idSite: SITE,
      body: { value: "new" }
    });
    expect(rig.audits).toEqual([
      {
        tool: "vrm_set_probe",
        idSite: SITE,
        outcome: "applied",
        approval: "host",
        changes: [{ field: "value", before: "old", after: "new" }],
        verified: true
      }
    ]);
    expect(rig.runtime.sent).toEqual([rig.clock.now]);
  });
});

describe("runGate with a legacy (push) approval", () => {
  it("asks with the summary and the approval timeout, then writes", async () => {
    const rig = setup();
    expect(await run(rig)).toMatchObject({ outcome: "applied", approval: "elicitation" });
    expect(rig.interaction.elicit).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "form",
        message:
          'Site "Home" (idSite 1): set it to "new".\n- Value: "old" -> "new"\nApprove to apply it. Declining or cancelling changes nothing.'
      }),
      60_000
    );
  });

  it("uses the default timeout when none is configured", async () => {
    const rig = setup();
    const { approvalTimeoutMs: _unused, ...write } = rig.host.deps.write!;
    await runGate(
      { ...rig.host, deps: { ...rig.host.deps, write } },
      probe({}, () => rig),
      args(),
      rig.ctx
    );
    expect(rig.interaction.elicit).toHaveBeenCalledWith(expect.anything(), 300_000);
  });

  it.each([
    [
      { action: "decline" },
      "declined",
      "The human declined. Nothing was written; do not retry unless they ask for it."
    ],
    [{ action: "cancel" }, "cancelled", "The human cancelled the approval. Nothing was written."],
    [
      { action: "accept", content: { approve: 1 } },
      "not_approved",
      "The approval answer was not a clear yes. Nothing was written."
    ]
  ] as const)("%j writes nothing (%s)", async (answer, outcome, message) => {
    const rig = setup();
    rig.interaction.elicit = vi.fn(() => Promise.resolve(answer as never));
    expect(await run(rig)).toMatchObject({ outcome, approval: "elicitation", verified: null, message });
    expect(rig.executeWrite).not.toHaveBeenCalled();
    expect(rig.audits).toEqual([expect.objectContaining({ outcome, verified: null })]);
    expect(rig.audits[0]).not.toHaveProperty("reason");
  });

  it("a timeout lapses the approval", async () => {
    const rig = setup();
    rig.interaction.elicit = vi.fn(() =>
      Promise.reject(Object.assign(new Error("Request timed out"), { code: "REQUEST_TIMEOUT" }))
    );
    expect(await run(rig)).toMatchObject({ outcome: "timed_out" });
    expect(rig.executeWrite).not.toHaveBeenCalled();
  });

  it.each([
    [new Error("connection closed"), "connection closed"],
    [Object.assign(new Error("other"), { code: "SEND_FAILED" }), "other"],
    ["just text", "just text"],
    [null, "null"]
  ])("a failed request (%s) is not an approval", async (thrown, reason) => {
    const rig = setup();
    rig.interaction.elicit = vi.fn(() => Promise.reject(thrown as Error));
    expect(await run(rig)).toMatchObject({ outcome: "not_approved" });
    expect(rig.audits).toEqual([expect.objectContaining({ outcome: "not_approved", reason })]);
    expect(rig.executeWrite).not.toHaveBeenCalled();
  });

  it("audits a refusal that is not an Error as text", async () => {
    const rig = setup();
    Object.defineProperty(rig.interaction, "canElicit", {
      get: () => {
        throw "capabilities unreadable" as unknown as Error;
      }
    });
    await expect(run(rig)).rejects.toBe("capabilities unreadable");
    expect(rig.audits).toEqual([expect.objectContaining({ outcome: "refused", reason: "capabilities unreadable" })]);
  });

  it("re-plans after the answer and refuses, writing nothing, when the site changed meanwhile", async () => {
    const rig = setup();
    rig.interaction.elicit = vi.fn(() => {
      rig.state.value = "changed";
      return Promise.resolve({ action: "accept" as const, content: { approve: true } });
    });
    const error = await failure(run(rig));
    expect(error).toMatchObject({
      code: "approval_required",
      what: "The approval could not be verified",
      why: "the site changed while the approval was open, so the approved change is out of date",
      hint: "Nothing was written. Call the tool again to get a new approval request."
    });
    expect(rig.executeWrite).not.toHaveBeenCalled();
    expect(rig.audits).toEqual([expect.objectContaining({ outcome: "refused", reason: error.message })]);
  });

  it.each([
    [new VrmError("upstream_unavailable"), "VRM is unavailable"],
    ["text", "text"]
  ])("audits a re-plan that fails after approval (%s), and writes nothing", async (thrown, reason) => {
    const rig = setup();
    rig.interaction.elicit = vi.fn(() => {
      rig.state.failRead = thrown;
      return Promise.resolve({ action: "accept" as const, content: { approve: true } });
    });
    await expect(run(rig)).rejects.toBe(thrown);
    expect(rig.executeWrite).not.toHaveBeenCalled();
    expect(rig.audits).toEqual([expect.objectContaining({ outcome: "refused", reason })]);
  });

  it("writes when the re-planned change is the one approved", async () => {
    const rig = setup();
    expect(await run(rig)).toMatchObject({ outcome: "applied" });
    // Read once to plan, once to re-plan after the answer, once to verify.
    expect(rig.vrm.requests.filter((request) => request.route === "users.me")).toHaveLength(2);
    expect(rig.executeWrite).toHaveBeenCalledTimes(1);
  });

  it("refuses a value to write that cannot be shown as it is, before asking", async () => {
    const rig = setup();
    const error = await failure(run(rig, undefined, args("evil\u202Etext")));
    expect(error.what).toBe("A value to write cannot be shown as it is");
    expect(rig.interaction.elicit).not.toHaveBeenCalled();
    expect(rig.executeWrite).not.toHaveBeenCalled();
  });

  it("refuses a client that cannot ask, and audits the refusal", async () => {
    const rig = setup({}, { canElicit: false });
    const error = await failure(run(rig));
    expect(error.code).toBe("approval_required");
    expect(rig.audits).toEqual([expect.objectContaining({ outcome: "refused", reason: error.message })]);
  });

  it("re-checks the hourly budget after approval and refuses if it was used up meanwhile", async () => {
    const rig = setup({ VRM_WRITE_MAX_PER_HOUR: "1" });
    rig.interaction.elicit = vi.fn(() => {
      rig.runtime.sent.push(rig.clock.now);
      return Promise.resolve({ action: "accept" as const, content: { approve: true } });
    });
    const error = await failure(run(rig));
    expect(error).toMatchObject({ code: "rate_limited", retryAfterSeconds: 3600 });
    expect(rig.audits).toEqual([expect.objectContaining({ outcome: "refused", reason: "hourly write limit reached" })]);
    expect(rig.executeWrite).not.toHaveBeenCalled();
  });
});

describe("runGate with a modern (input_required) approval", () => {
  const ask = async (rig: Rig, callArgs = args()) => {
    const result = (await run(rig, undefined, callArgs)) as InputRequiredResult;
    expect(isInputRequiredResult(result)).toBe(true);
    return result;
  };
  const answerWith = (rig: Rig, state: string | undefined, content: unknown = { approve: true }, action = "accept") => {
    rig.interaction.inputResponses = { [APPROVAL_KEY]: { action, content } };
    rig.interaction.requestState = state;
  };

  it("asks first with a signed, expiring, single-use requestState", async () => {
    const rig = setup({}, { modern: true });
    const result = await ask(rig);
    expect(result.inputRequests?.[APPROVAL_KEY]).toEqual({
      method: "elicitation/create",
      params: {
        mode: "form",
        message:
          'Site "Home" (idSite 1): set it to "new".\n- Value: "old" -> "new"\nApprove to apply it. Declining or cancelling changes nothing.',
        requestedSchema: expect.objectContaining({ required: ["approve"] })
      }
    });
    const check = await checkState(rig.runtime, result.requestState, rig.clock.now);
    expect(check).toEqual({
      ok: true,
      claims: {
        tool: "vrm_set_probe",
        args: await digest(args()),
        plan: expect.stringMatching(/^[0-9a-f]{64}$/),
        exp: rig.clock.now + 60_000,
        nonce: expect.any(String)
      }
    });
    expect(rig.executeWrite).not.toHaveBeenCalled();
    expect(rig.audits).toEqual([]);
  });

  it("writes once on an approved answer, and refuses the same approval a second time", async () => {
    const rig = setup({}, { modern: true });
    const { requestState } = await ask(rig);
    answerWith(rig, requestState);
    expect(await run(rig)).toMatchObject({ outcome: "applied", approval: "elicitation", verified: true });
    rig.state.value = "old";
    const replay = await failure(run(rig));
    expect(replay).toMatchObject({
      code: "approval_required",
      what: "The approval could not be verified",
      why: "the approval's requestState is replayed",
      hint: "Nothing was written. Call the tool again to get a new approval request."
    });
    expect(rig.executeWrite).toHaveBeenCalledTimes(1);
    expect(rig.audits.map((entry) => entry.outcome)).toEqual(["applied", "refused"]);
  });

  it.each([
    ["decline", "declined"],
    ["cancel", "cancelled"]
  ] as const)("a %s needs no state and writes nothing", async (action, outcome) => {
    const rig = setup({}, { modern: true });
    answerWith(rig, undefined, undefined, action);
    expect(await run(rig)).toMatchObject({ outcome });
    expect(rig.executeWrite).not.toHaveBeenCalled();
  });

  it("an unticked or malformed answer writes nothing", async () => {
    const rig = setup({}, { modern: true });
    answerWith(rig, undefined, { approve: false });
    expect(await run(rig)).toMatchObject({ outcome: "declined" });
    answerWith(rig, undefined, { approve: "yes" });
    expect(await run(rig)).toMatchObject({ outcome: "not_approved" });
    expect(rig.executeWrite).not.toHaveBeenCalled();
  });

  it("an answer after the state lapsed writes nothing", async () => {
    const rig = setup({}, { modern: true });
    const { requestState } = await ask(rig);
    rig.clock.now += 60_000;
    answerWith(rig, requestState);
    expect(await run(rig)).toMatchObject({ outcome: "timed_out" });
    expect(rig.executeWrite).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined],
    ["forged", "abc.def"]
  ])("an approval with a %s requestState is refused", async (_label, state) => {
    const rig = setup({}, { modern: true });
    answerWith(rig, state);
    const error = await failure(run(rig));
    expect(error.why).toBe("the approval's requestState is invalid");
    expect(rig.executeWrite).not.toHaveBeenCalled();
  });

  it("an approval minted for another tool or other arguments is refused", async () => {
    const rig = setup({}, { modern: true });
    const claims = { tool: "vrm_set_probe", args: await digest(args()), plan: "p", exp: rig.clock.now + 1000 };
    for (const forged of [
      { ...claims, tool: "vrm_set_other", nonce: "1" },
      { ...claims, args: await digest(args("other")), nonce: "2" }
    ]) {
      answerWith(rig, await mintState(rig.runtime, forged));
      const error = await failure(run(rig));
      expect(error.why).toBe("the approval was given for a different call");
    }
    expect(rig.executeWrite).not.toHaveBeenCalled();
  });

  it("asks again, saying so, when the planned change differs from what was approved", async () => {
    const rig = setup({}, { modern: true });
    const { requestState } = await ask(rig);
    rig.state.value = "older";
    answerWith(rig, requestState);
    const again = (await run(rig)) as InputRequiredResult;
    expect(isInputRequiredResult(again)).toBe(true);
    const params = (again.inputRequests?.[APPROVAL_KEY] as { params: { message: string } }).params;
    expect(params.message).toBe(
      'The site changed since you were asked. Please review again.\nSite "Home" (idSite 1): set it to "new".\n- Value: "older" -> "new"\nApprove to apply it. Declining or cancelling changes nothing.'
    );
    answerWith(rig, again.requestState);
    expect(await run(rig)).toMatchObject({ outcome: "applied" });
    expect(rig.executeWrite).toHaveBeenCalledTimes(1);
  });

  it("refuses a client that cannot ask before minting anything", async () => {
    const rig = setup({}, { modern: true, canElicit: false });
    expect((await failure(run(rig))).code).toBe("approval_required");
  });
});

describe("runGate after the write", () => {
  const hostRig = () => setup({ VRM_WRITE_APPROVAL: "host" });

  it("audits a VRM failure with its code and status, and restates it", async () => {
    const rig = hostRig();
    rig.executeWrite.mockRejectedValueOnce(new VrmError("forbidden", { httpStatus: 403 }));
    const error = await failure(run(rig));
    expect(error.what).toMatch(/^VRM refused the change/);
    expect(rig.audits).toEqual([expect.objectContaining({ outcome: "failed", code: "forbidden", httpStatus: 403 })]);
  });

  it("audits a failure without a status", async () => {
    const rig = hostRig();
    rig.executeWrite.mockRejectedValueOnce(new VrmError("network"));
    await failure(run(rig));
    expect(rig.audits[0]).toEqual(expect.objectContaining({ outcome: "failed", code: "network" }));
    expect(rig.audits[0]).not.toHaveProperty("httpStatus");
  });

  it.each([
    [new DOMException("The operation was aborted.", "AbortError"), "The operation was aborted."],
    ["text", "text"]
  ])(
    "an interrupted write (%s) is reported as maybe applied, with the read tool, and audited with a code",
    async (thrown, why) => {
      const rig = hostRig();
      rig.executeWrite.mockRejectedValueOnce(thrown);
      const error = await failure(run(rig));
      expect(error).toMatchObject({
        code: "network",
        what: "VRM did not confirm the change: The write was interrupted",
        why,
        retryable: false,
        route: "write.favorite",
        hint: "The change may or may not have been applied; it was not retried. Check with vrm_get_probe before asking again."
      });
      expect(rig.audits).toEqual([
        {
          tool: "vrm_set_probe",
          idSite: SITE,
          outcome: "failed",
          approval: "host",
          changes: [{ field: "value", before: "old", after: "new" }],
          verified: null,
          code: "network"
        }
      ]);
    }
  );

  it("hands the caller's signal to the core, which honours it only until the write is sent", async () => {
    const rig = hostRig();
    const controller = new AbortController();
    await runGate(
      rig.host,
      probe({}, () => rig),
      args(),
      { ...rig.ctx, signal: controller.signal }
    );
    expect(rig.executeWrite.mock.calls[0]?.[0]).toMatchObject({ signal: controller.signal });
  });

  it("a write cancelled before it was sent is audited as cancelled and says nothing was sent", async () => {
    const rig = hostRig();
    const cancelled = new VrmError("cancelled", { why: "w", route: "write.favorite" });
    rig.executeWrite.mockRejectedValueOnce(cancelled);
    await expect(run(rig)).rejects.toBe(cancelled);
    expect(cancelled.hint).toBe(
      "Nothing was sent, so nothing changed. Call the tool again if the change is still wanted."
    );
    expect(rig.audits).toEqual([
      expect.objectContaining({ outcome: "cancelled", code: "cancelled", reason: cancelled.message, verified: null })
    ]);
  });

  it.each([
    [new Error("boom"), "boom"],
    ["text", "text"]
  ])("a failed read-back (%s) is unverified and logged", async (thrown, why) => {
    const rig = hostRig();
    rig.executeWrite.mockImplementationOnce(() => {
      rig.state.failRead = thrown;
      return Promise.resolve({});
    });
    expect(await run(rig)).toMatchObject({
      outcome: "applied",
      verified: false,
      changes: [{ actual: null }],
      message:
        "VRM accepted the change, but reading it back failed, so it is unverified. Check with vrm_get_probe; do not resend it blindly."
    });
    const line = rig.logs
      .map((text) => JSON.parse(text) as Record<string, unknown>)
      .find((item) => item.msg === "write read-back failed");
    expect(line).toMatchObject({ level: "warn", tool: "vrm_set_probe", why });
    expect(rig.audits).toEqual([expect.objectContaining({ outcome: "applied", verified: false })]);
  });

  it("uses the tool's own verify when it has one", async () => {
    for (const [verdict, message] of [
      [null, "VRM accepted the change. VRM offers no way to read this value back, so it is not verified."],
      [
        false,
        "VRM accepted the change, but the read-back does not show it (unverified). Check with vrm_get_probe; do not resend it blindly."
      ],
      [true, "The change was sent to VRM once and read back."]
    ] as const) {
      const rig = hostRig();
      const verify = vi.fn(() => verdict);
      expect(
        await run(
          rig,
          probe({ verify }, () => rig)
        )
      ).toMatchObject({ verified: verdict, message });
      expect(verify).toHaveBeenCalledWith(
        { value: "old" },
        { value: "new" },
        expect.objectContaining({ action: 'set it to "new"' })
      );
    }
  });

  it("reports a field the read-back lacks as null", async () => {
    const rig = hostRig();
    const def = probe({ observe: (_a, state) => (state === "old" ? { value: state } : {}) }, () => rig);
    expect(await run(rig, def)).toMatchObject({ verified: false, changes: [{ actual: null }] });
  });
});
