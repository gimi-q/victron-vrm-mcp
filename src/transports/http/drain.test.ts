import { afterEach, describe, expect, it, vi } from "vitest";
import { Drainer } from "./drain.js";
import type { DrainTimers } from "./drain.js";

function fakeServer() {
  const calls: string[] = [];
  let closeCallback: (() => void) | undefined;
  return {
    calls,
    server: {
      close: (callback: () => void) => {
        calls.push("close");
        closeCallback = callback;
      },
      closeIdleConnections: () => calls.push("closeIdle"),
      closeAllConnections: () => calls.push("closeAll")
    },
    /** Node calls the close callback once every connection has ended. */
    listenerClosed: () => {
      closeCallback?.();
    }
  };
}

function fakeTimers() {
  const pending = new Map<number, () => void>();
  let next = 0;
  const timers: DrainTimers = {
    set: (callback, ms) => {
      expect(ms).toBe(5_000);
      pending.set(++next, callback);
      return next;
    },
    clear: (handle) => {
      pending.delete(handle as number);
    }
  };
  return {
    timers,
    pending,
    fire: () => {
      [...pending.values()].forEach((callback) => {
        callback();
      });
    }
  };
}

function setup() {
  const fake = fakeServer();
  const clock = fakeTimers();
  const events: string[] = [];
  const drainer = new Drainer({
    server: fake.server,
    timeoutMs: 5_000,
    onDrain: () => events.push("drain"),
    onClosed: () => {
      events.push("closed");
      return Promise.resolve();
    },
    timers: clock.timers
  });
  return { ...fake, ...clock, events, drainer };
}

describe("Drainer", () => {
  it("counts requests in flight", () => {
    const { drainer, calls } = setup();
    drainer.requestStarted();
    drainer.requestStarted();
    expect(drainer.inFlight).toBe(2);
    drainer.requestFinished();
    expect(drainer.inFlight).toBe(1);
    drainer.requestFinished();
    expect(drainer.inFlight).toBe(0);
    // Not draining: finishing requests closes nothing.
    expect(calls).toEqual([]);
  });

  it("when idle: stops admitting, stops listening, closes every connection, then resolves", async () => {
    const { drainer, calls, events, listenerClosed, pending } = setup();
    const closing = drainer.close();
    expect(events).toEqual(["drain"]);
    expect(calls).toEqual(["close", "closeIdle", "closeAll"]);
    expect(pending.size).toBe(1);
    listenerClosed();
    await closing;
    expect(events).toEqual(["drain", "closed"]);
    expect(pending.size).toBe(0); // the drain timer was cleared
  });

  it("waits for the last in-flight request before closing connections", async () => {
    const { drainer, calls, listenerClosed } = setup();
    drainer.requestStarted();
    drainer.requestStarted();
    const closing = drainer.close();
    expect(calls).toEqual(["close", "closeIdle"]);
    drainer.requestFinished();
    expect(calls).toEqual(["close", "closeIdle"]);
    drainer.requestFinished();
    expect(calls).toEqual(["close", "closeIdle", "closeAll"]);
    listenerClosed();
    await closing;
  });

  it("cuts in-flight requests when the drain timeout fires", () => {
    const { drainer, calls, fire } = setup();
    drainer.requestStarted();
    void drainer.close();
    expect(calls).not.toContain("closeAll");
    fire();
    expect(calls).toEqual(["close", "closeIdle", "closeAll"]);
  });

  it("a second close closes every connection at once and returns the same promise", () => {
    const { drainer, calls, events } = setup();
    drainer.requestStarted();
    const first = drainer.close();
    const second = drainer.close();
    expect(second).toBe(first);
    expect(calls).toEqual(["close", "closeIdle", "closeAll"]);
    expect(events).toEqual(["drain"]);
  });

  describe("with real timers", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    it("uses setTimeout and clearTimeout by default", async () => {
      vi.useFakeTimers();
      const fake = fakeServer();
      const drainer = new Drainer({
        server: fake.server,
        timeoutMs: 1_000,
        onDrain: () => undefined,
        onClosed: () => Promise.resolve()
      });
      drainer.requestStarted();
      const closing = drainer.close();
      vi.advanceTimersByTime(999);
      expect(fake.calls).toEqual(["close", "closeIdle"]);
      vi.advanceTimersByTime(1);
      expect(fake.calls).toEqual(["close", "closeIdle", "closeAll"]);
      fake.listenerClosed();
      await closing;
      expect(vi.getTimerCount()).toBe(0);
    });

    it("clears the timer when the listener closes first", async () => {
      vi.useFakeTimers();
      const fake = fakeServer();
      const drainer = new Drainer({
        server: fake.server,
        timeoutMs: 1_000,
        onDrain: () => undefined,
        onClosed: () => Promise.resolve()
      });
      const closing = drainer.close();
      fake.listenerClosed();
      await closing;
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
