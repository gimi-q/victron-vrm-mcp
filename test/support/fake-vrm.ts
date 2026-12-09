/**
 * In-process fake of the VRM v2 API and the VRM Reports API.
 *
 * It is a `fetch` implementation, injected through VrmHttp's `testOnly.fetch`, so no socket is
 * opened. Routes are scripted per test; every request is recorded; replies can be JSON, raw
 * bodies, HTML pages, redirects, network failures or hangs. `assertNoTokenLeak` checks that no
 * known token appears in anything a tool returned.
 *
 * Unscripted requests answer 404 with a VRM-style JSON error, so a missing script fails loudly.
 */
import { expect } from "vitest";
import type { Host } from "../../src/vrm/routes.js";

export const FAKE_BASE_URLS: Readonly<Record<Host, string>> = {
  api: "https://vrm.fake.test/v2",
  reports: "https://reports.fake.test"
};

export interface RecordedRequest {
  readonly host: Host;
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly headers: Headers;
  readonly body: string | undefined;
  readonly url: string;
  /** The signal fetch was called with (to check cancellation reaches the network layer). */
  readonly signal: AbortSignal | undefined;
}

export type FakeReply =
  | {
      readonly status?: number;
      readonly json?: unknown;
      readonly body?: string | Uint8Array;
      readonly headers?: Readonly<Record<string, string>>;
    }
  | { readonly networkError: string }
  | { readonly hang: true }
  | {
      readonly stream: readonly string[];
      readonly failAfter?: boolean;
      readonly headers?: Readonly<Record<string, string>>;
    };

export type FakeHandler = (request: RecordedRequest) => FakeReply | Promise<FakeReply>;

interface Script {
  readonly host: Host;
  readonly method: string;
  readonly path: string | RegExp;
  readonly replies: (FakeReply | FakeHandler)[];
}

export const DEMO_TOKEN = "demo-jwt-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

export class FakeVrm {
  readonly requests: RecordedRequest[] = [];
  private readonly scripts: Script[] = [];
  /** Tokens that must never appear in tool output. */
  readonly secrets = new Set<string>([DEMO_TOKEN]);

  /**
   * Scripts a route. Several replies are served in order; the last one repeats.
   * `path` is relative to the host base, e.g. "/users/me".
   */
  on(method: string, path: string | RegExp, ...replies: (FakeReply | FakeHandler)[]): this {
    return this.onHost("api", method, path, ...replies);
  }

  onReports(method: string, path: string | RegExp, ...replies: (FakeReply | FakeHandler)[]): this {
    return this.onHost("reports", method, path, ...replies);
  }

  onHost(host: Host, method: string, path: string | RegExp, ...replies: (FakeReply | FakeHandler)[]): this {
    this.scripts.unshift({ host, method, path, replies });
    return this;
  }

  /** The demo login endpoint, as VRM serves it today. */
  withDemoLogin(token = DEMO_TOKEN): this {
    this.secrets.add(token);
    return this.on("GET", "/auth/loginAsDemo", { json: { token } });
  }

  requestsTo(path: string): RecordedRequest[] {
    return this.requests.filter((request) => request.path === path);
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const host: Host | undefined =
      url.origin === new URL(FAKE_BASE_URLS.reports).origin
        ? "reports"
        : url.origin === new URL(FAKE_BASE_URLS.api).origin
          ? "api"
          : undefined;
    if (host === undefined) throw new TypeError(`fake VRM: request to unexpected origin ${url.origin}`);
    const basePath = new URL(FAKE_BASE_URLS[host]).pathname.replace(/\/$/, "");
    const recorded: RecordedRequest = {
      host,
      method: init?.method ?? "GET",
      path: url.pathname.startsWith(basePath) ? url.pathname.slice(basePath.length) : url.pathname,
      query: url.searchParams,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : undefined,
      url: url.href,
      signal: init?.signal ?? undefined
    };
    this.requests.push(recorded);
    const reply = await this.replyFor(recorded);
    return this.toResponse(reply, init?.signal ?? undefined);
  };

  private async replyFor(request: RecordedRequest): Promise<FakeReply> {
    const script = this.scripts.find(
      (candidate) =>
        candidate.host === request.host &&
        candidate.method === request.method &&
        (typeof candidate.path === "string" ? candidate.path === request.path : candidate.path.test(request.path))
    );
    if (script === undefined) {
      return {
        status: 404,
        json: { success: false, errors: `fake VRM: no script for ${request.method} ${request.path}` }
      };
    }
    const next = script.replies.length > 1 ? script.replies.shift() : script.replies[0];
    return typeof next === "function" ? next(request) : (next as FakeReply);
  }

  private toResponse(reply: FakeReply, signal: AbortSignal | undefined): Promise<Response> {
    if ("networkError" in reply) return Promise.reject(new TypeError(reply.networkError));
    if ("hang" in reply) {
      return new Promise<Response>((_resolve, reject) => {
        const abort = () => {
          reject(signal?.reason as Error);
        };
        if (signal?.aborted === true) abort();
        signal?.addEventListener("abort", abort, { once: true });
      });
    }
    if ("stream" in reply) {
      const parts = [...reply.stream];
      const encoder = new TextEncoder();
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          const part = parts.shift();
          if (part !== undefined) controller.enqueue(encoder.encode(part));
          else if (reply.failAfter === true) controller.error(new TypeError("socket hang up"));
          else controller.close();
        }
      });
      return Promise.resolve(
        new Response(body, { status: 200, headers: { "content-type": "application/json", ...reply.headers } })
      );
    }
    const headers = new Headers(reply.headers);
    let body: string | Uint8Array | null = reply.body ?? null;
    if (reply.json !== undefined) {
      body = JSON.stringify(reply.json);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
    }
    const status = reply.status ?? 200;
    const nullBody = [204, 205, 304].includes(status);
    return Promise.resolve(
      new Response(nullBody ? null : (body as ConstructorParameters<typeof Response>[0]), { status, headers })
    );
  }

  /** Fails the test if any known token appears anywhere in `output` (deep, as JSON). */
  assertNoTokenLeak(output: unknown): void {
    const text = JSON.stringify(output);
    for (const secret of this.secrets) expect(text).not.toContain(secret);
  }
}
