import { describe, expect, it } from "vitest";
import {
  APPROVAL_KEY,
  APPROVAL_SCHEMA,
  APPROVAL_TIMEOUT_MS,
  approvalRequest,
  checkState,
  decide,
  digest,
  mintState,
  newNonce
} from "./approval.js";
import { createWriteRuntime } from "./state.js";
import type { Claims } from "./approval.js";

const CLAIMS: Claims = {
  tool: "vrm_set_favorite",
  args: "a".repeat(64),
  plan: "b".repeat(64),
  exp: 2_000,
  nonce: "n1"
};

describe("the approval request", () => {
  it("is a form with one approve tick, unticked by default", () => {
    expect(APPROVAL_KEY).toBe("approval");
    expect(APPROVAL_TIMEOUT_MS).toBe(300_000);
    expect(approvalRequest("Do it?")).toEqual({ mode: "form", message: "Do it?", requestedSchema: APPROVAL_SCHEMA });
    expect(APPROVAL_SCHEMA).toEqual({
      type: "object",
      properties: {
        approve: {
          type: "boolean",
          title: "Apply this change",
          description:
            "Tick to apply the change described above. Leave it unticked, decline or cancel to change nothing.",
          default: false
        }
      },
      required: ["approve"]
    });
  });
});

describe("decide", () => {
  it.each([
    [{ action: "accept", content: { approve: true } }, "approved"],
    [{ action: "accept", content: { approve: false } }, "declined"],
    [{ action: "decline" }, "declined"],
    [{ action: "decline", content: { approve: true } }, "declined"],
    [{ action: "cancel" }, "cancelled"],
    [{ action: "cancel", content: { approve: true } }, "cancelled"],
    [{ kind: "elicit", action: "accept", content: { approve: true } }, "approved"],
    [{ action: "accept", content: { approve: "true" } }, "malformed"],
    [{ action: "accept", content: { approve: 1 } }, "malformed"],
    [{ action: "accept", content: { approve: true, extra: 1 } }, "malformed"],
    [{ action: "accept", content: {} }, "malformed"],
    [{ action: "accept" }, "malformed"],
    [{ action: "yes", content: { approve: true } }, "malformed"],
    [{}, "malformed"],
    [null, "malformed"],
    ["accept", "malformed"]
  ])("%j is %s", (answer, decision) => {
    expect(decide(answer)).toBe(decision);
  });
});

describe("digest and nonce", () => {
  it("is the sha256 of the JSON text, stable for equal values", async () => {
    expect(await digest({ a: 1 })).toBe(await digest({ a: 1 }));
    expect(await digest({ a: 1 })).not.toBe(await digest({ a: 2 }));
    expect(await digest("")).toBe("12ae32cb1ec02d01eda3581b127c1fee3b0dc53572ed6baf239721a03d82e126");
  });

  it("makes unguessable url-safe nonces", () => {
    const nonces = new Set(Array.from({ length: 50 }, newNonce));
    expect(nonces.size).toBe(50);
    for (const nonce of nonces) expect(nonce).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });
});

describe("requestState", () => {
  it("round-trips its claims once, then reports a replay", async () => {
    const runtime = createWriteRuntime();
    const state = await mintState(runtime, CLAIMS);
    expect(state).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    expect(await checkState(runtime, state, 1_999)).toEqual({ ok: true, claims: CLAIMS });
    expect(await checkState(runtime, state, 1_999)).toEqual({ ok: false, why: "replayed" });
  });

  it("lapses at its expiry", async () => {
    const runtime = createWriteRuntime();
    expect(await checkState(runtime, await mintState(runtime, CLAIMS), 2_000)).toEqual({ ok: false, why: "expired" });
  });

  it("rejects a state signed by another process (another key)", async () => {
    const state = await mintState(createWriteRuntime(), CLAIMS);
    expect(await checkState(createWriteRuntime(), state, 0)).toEqual({ ok: false, why: "invalid" });
  });

  it("rejects any change to the payload or the signature", async () => {
    const runtime = createWriteRuntime();
    const [payload, signature] = (await mintState(runtime, CLAIMS)).split(".") as [string, string];
    const forged = btoa(JSON.stringify({ ...CLAIMS, exp: 9e15 }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    const flipped = `${signature.slice(0, -2)}${signature.endsWith("AA") ? "AB" : "AA"}`;
    for (const state of [`${forged}.${signature}`, `${payload}.${flipped}`]) {
      expect(await checkState(runtime, state, 0)).toEqual({ ok: false, why: "invalid" });
    }
  });

  it.each([undefined, "", ".", "abc", "abc.", ".abc", "a.b.c", "ab$c.def", "abcde.fgh", "abc.de+f", "YQ.YQ"])(
    "rejects the malformed state %j",
    async (state) => {
      expect(await checkState(createWriteRuntime(), state, 0)).toEqual({ ok: false, why: "invalid" });
    }
  );
});
