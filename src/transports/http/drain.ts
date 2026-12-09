/**
 * Graceful drain for the Node HTTP server, separated from the socket code so every step can be
 * tested deterministically.
 *
 * close():
 *   1. stop admitting MCP requests (onDrain: /readyz turns 503, new requests on kept-alive sockets
 *      get 503 with Connection: close);
 *   2. stop listening and close idle kept-alive sockets;
 *   3. as soon as no request is in flight, close every connection; if requests are still running
 *      after timeoutMs, close every connection anyway;
 *   4. once the listener has closed, run onClosed and resolve.
 * A second close() while draining closes every connection at once and returns the same promise.
 */

/** The slice of node:http Server the drainer drives. */
export interface DrainableServer {
  close(callback: () => void): unknown;
  closeIdleConnections(): void;
  closeAllConnections(): void;
}

export interface DrainTimers {
  set(callback: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: DrainTimers = {
  set: (callback, ms) => setTimeout(callback, ms),
  clear: (handle) => {
    clearTimeout(handle as ReturnType<typeof setTimeout>);
  }
};

export interface DrainOptions {
  readonly server: DrainableServer;
  readonly timeoutMs: number;
  /** Called first, synchronously: stop admitting requests. */
  readonly onDrain: () => void;
  /** Called after the listener has closed (release the MCP handler). */
  readonly onClosed: () => Promise<void>;
  readonly timers?: DrainTimers;
}

export class Drainer {
  private active = 0;
  private draining = false;
  private closing: Promise<void> | undefined;
  private readonly timers: DrainTimers;

  constructor(private readonly options: DrainOptions) {
    this.timers = options.timers ?? realTimers;
  }

  /** Requests currently being served. */
  get inFlight(): number {
    return this.active;
  }

  requestStarted(): void {
    this.active++;
  }

  requestFinished(): void {
    this.active--;
    if (this.draining && this.active === 0) this.options.server.closeAllConnections();
  }

  close(): Promise<void> {
    const { server } = this.options;
    if (this.closing !== undefined) {
      server.closeAllConnections();
      return this.closing;
    }
    this.options.onDrain();
    this.draining = true;
    this.closing = new Promise<void>((resolve) => {
      const timer = this.timers.set(() => {
        server.closeAllConnections();
      }, this.options.timeoutMs);
      server.close(() => {
        this.timers.clear(timer);
        void this.options.onClosed().then(resolve);
      });
      server.closeIdleConnections();
      if (this.active === 0) server.closeAllConnections();
    });
    return this.closing;
  }
}
