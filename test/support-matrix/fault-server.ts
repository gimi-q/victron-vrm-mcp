/**
 * The real server factory wired to a fetch that answers every VRM request with one scripted
 * fault. Unlike the scriptable FakeVrm, the reply is a raw Response factory, so a test can build
 * bodies the fake cannot express: a body that drips bytes slower than the timeout (slow loris),
 * or a stream that errors after a partial chunk. Like real fetch, every body stream errors when
 * the request's AbortSignal fires.
 */
import { parseConfig } from "../../src/config.js";
import { createLogger } from "../../src/log.js";
import { createServerFactory } from "../../src/server.js";
import { createVrmRuntime } from "../../src/vrm/http.js";
import { ManualClock } from "../support/clock.js";
import { FAKE_BASE_URLS } from "../support/fake-vrm.js";
import type { McpServer } from "@modelcontextprotocol/server";

export type Reply = (signal: AbortSignal | undefined) => Response | Promise<Response>;

export interface FaultServer {
  readonly factory: () => McpServer;
  readonly clock: ManualClock;
  readonly logs: string[];
  /** Every URL fetched, in order. */
  readonly urls: string[];
  /** Every X-Authorization header sent (to prove the token reached the fetch layer). */
  readonly authHeaders: (string | null)[];
}

export function faultServer(env: Record<string, string>, reply: Reply): FaultServer {
  const { config } = parseConfig(env);
  const clock = new ManualClock();
  const logs: string[] = [];
  const urls: string[] = [];
  const authHeaders: (string | null)[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    urls.push(input instanceof Request ? input.url : String(input));
    authHeaders.push(new Headers(init?.headers).get("x-authorization"));
    const signal = init?.signal ?? undefined;
    if (signal?.aborted === true) throw signal.reason;
    return abortable(await reply(signal), signal);
  };
  const factory = createServerFactory({
    config,
    logger: createLogger({ level: "debug", sink: (line) => logs.push(line) }),
    // The breaker would open after five failures and turn a multi-request tool's later errors into
    // circuit_open; the matrix is about how each response maps, and src/vrm/breaker.test.ts and
    // src/vrm/http.test.ts cover the breaker itself.
    runtime: createVrmRuntime({ breaker: { threshold: 1_000, openMs: 30_000 } }),
    testOnly: { fetch: fetchImpl, baseUrls: FAKE_BASE_URLS, clock, random: () => 0 },
    now: () => clock.now()
  });
  return { factory, clock, logs, urls, authHeaders };
}

/** Re-wraps a body so it errors with the signal's reason on abort, as undici's fetch does. */
function abortable(response: Response, signal: AbortSignal | undefined): Response {
  if (response.body === null || signal === undefined) return response;
  const reader = response.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      signal.addEventListener(
        "abort",
        () => {
          controller.error(signal.reason);
          void reader.cancel().catch(() => undefined);
        },
        { once: true }
      );
    },
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    }
  });
  return new Response(body, { status: response.status, headers: response.headers });
}

const encoder = new TextEncoder();

/** A body that sends one byte, then waits `everyMs` between bytes, forever (until aborted). */
export function slowLorisBody(everyMs: number): ReadableStream<Uint8Array> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      return new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          controller.enqueue(encoder.encode(" "));
          resolve();
        }, everyMs);
      });
    },
    cancel() {
      clearTimeout(timer);
    }
  });
}

/** A body that sends `first` and then fails as if the peer reset the connection. */
export function resetAfter(first: string): ReadableStream<Uint8Array> {
  let sent = false;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sent) {
        sent = true;
        controller.enqueue(encoder.encode(first));
        return;
      }
      const reset = Object.assign(new TypeError("terminated"), { cause: { code: "ECONNRESET" } });
      controller.error(reset);
    }
  });
}
