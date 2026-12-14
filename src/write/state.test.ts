import { describe, expect, it } from "vitest";
import { HOUR_MS, budgetWait, createWriteRuntime, spendNonce, takeBudget } from "./state.js";

describe("hourly write budget", () => {
  it("allows maxPerHour writes in any rolling hour", () => {
    const runtime = createWriteRuntime();
    expect(HOUR_MS).toBe(3_600_000);
    expect(budgetWait(runtime, 0, 2)).toBe(0);
    expect(takeBudget(runtime, 0, 2)).toBe(true);
    expect(takeBudget(runtime, 1_000, 2)).toBe(true);
    expect(runtime.sent).toEqual([0, 1_000]);
    expect(takeBudget(runtime, 2_000, 2)).toBe(false);
    expect(runtime.sent).toEqual([0, 1_000]);
    // The oldest write leaves the window at exactly one hour after it was sent.
    expect(budgetWait(runtime, 2_000, 2)).toBe(3_598);
    expect(budgetWait(runtime, HOUR_MS - 1, 2)).toBe(1);
    expect(budgetWait(runtime, HOUR_MS, 2)).toBe(0);
    expect(runtime.sent).toEqual([1_000]);
    expect(takeBudget(runtime, HOUR_MS, 2)).toBe(true);
    expect(budgetWait(runtime, HOUR_MS, 2)).toBe(1);
  });

  it("waits for the write that frees a slot, not the oldest, when the cap was lowered", () => {
    const runtime = createWriteRuntime();
    for (const at of [0, 10_000, 20_000]) runtime.sent.push(at);
    expect(budgetWait(runtime, 30_000, 2)).toBe(3_580);
    expect(budgetWait(runtime, 30_000, 1)).toBe(3_590);
    expect(budgetWait(runtime, 30_000, 4)).toBe(0);
  });

  it("rounds a partial second up", () => {
    const runtime = createWriteRuntime();
    takeBudget(runtime, 0, 1);
    expect(budgetWait(runtime, 1, 1)).toBe(3_600);
    expect(budgetWait(runtime, 1_001, 1)).toBe(3_599);
  });
});

describe("approval nonces", () => {
  it("can be spent once, and are forgotten once they expire", () => {
    const runtime = createWriteRuntime();
    expect(spendNonce(runtime, "a", 100, 0)).toBe(true);
    expect(spendNonce(runtime, "a", 100, 50)).toBe(false);
    expect(spendNonce(runtime, "b", 200, 50)).toBe(true);
    expect([...runtime.spent.keys()]).toEqual(["a", "b"]);
    expect(spendNonce(runtime, "c", 300, 100)).toBe(true);
    expect([...runtime.spent.keys()]).toEqual(["b", "c"]);
  });

  it("holds a random per-process HMAC key", async () => {
    const key = await createWriteRuntime().key;
    expect(key.algorithm).toMatchObject({ name: "HMAC", hash: { name: "SHA-256" } });
    expect(key.extractable).toBe(false);
    expect(key.usages.sort()).toEqual(["sign", "verify"]);
  });
});
