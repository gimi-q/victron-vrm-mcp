import { afterEach, describe, expect, it, vi } from "vitest";
import { systemClock } from "./clock.js";

describe("systemClock", () => {
  it("reads Date.now", () => {
    const before = Date.now();
    expect(systemClock.now()).toBeGreaterThanOrEqual(before);
  });

  it("sleeps", async () => {
    const started = Date.now();
    await systemClock.sleep(20);
    expect(Date.now() - started).toBeGreaterThanOrEqual(15);
  });

  it("sleeps with a signal that never fires", async () => {
    await expect(systemClock.sleep(1, new AbortController().signal)).resolves.toBeUndefined();
  });

  it("rejects when aborted while sleeping", async () => {
    const controller = new AbortController();
    const sleeping = systemClock.sleep(10_000, controller.signal);
    controller.abort(new Error("cancelled"));
    await expect(sleeping).rejects.toThrow("cancelled");
  });

  it("rejects at once when already aborted", async () => {
    await expect(systemClock.sleep(10_000, AbortSignal.abort(new Error("gone")))).rejects.toThrow("gone");
  });

  describe("cleanup", () => {
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("clears its timer when aborted, so nothing stays scheduled", async () => {
      vi.useFakeTimers();
      const controller = new AbortController();
      const sleeping = systemClock.sleep(10_000, controller.signal);
      expect(vi.getTimerCount()).toBe(1);
      controller.abort(new Error("cancelled"));
      await expect(sleeping).rejects.toThrow("cancelled");
      expect(vi.getTimerCount()).toBe(0);
    });

    it("listens for abort once and stops listening when the sleep ends", async () => {
      vi.useFakeTimers();
      const signal = new AbortController().signal;
      const add = vi.spyOn(signal, "addEventListener");
      const remove = vi.spyOn(signal, "removeEventListener");
      const sleeping = systemClock.sleep(50, signal);
      expect(add).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
      await vi.advanceTimersByTimeAsync(50);
      await expect(sleeping).resolves.toBeUndefined();
      expect(remove).toHaveBeenCalledWith("abort", add.mock.calls[0]?.[1]);
    });
  });
});
