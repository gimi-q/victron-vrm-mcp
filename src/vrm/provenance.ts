/**
 * Wraps a VrmClient for the duration of one tool call and records where the data came from:
 * the oldest fetch time used, whether any part was served stale, and whether everything came
 * from the cache. The registry turns this into the `meta` block of every tool result.
 *
 * Runtime-agnostic: no Node imports.
 */
import type * as z from "zod";
import type { VrmClient, VrmRequest, VrmResponse } from "./http.js";

export interface Provenance {
  /** Oldest asOf among the responses used, or undefined when the call made no VRM request. */
  readonly asOf: number | undefined;
  readonly stale: boolean;
  /** True only when at least one response was used and every one came from the cache. */
  readonly cached: boolean;
}

export class RecordingVrmClient implements VrmClient {
  private oldest: number | undefined;
  private anyStale = false;
  private responses = 0;
  private fromCache = 0;

  constructor(private readonly inner: VrmClient) {}

  get demo(): boolean {
    return this.inner.demo;
  }

  async request<T = unknown>(request: VrmRequest): Promise<VrmResponse<T>> {
    return this.note(await this.inner.request<T>(request));
  }

  async getJson<S extends z.ZodType>(request: VrmRequest, schema: S): Promise<VrmResponse<z.output<S>>> {
    return this.note(await this.inner.getJson(request, schema));
  }

  provenance(): Provenance {
    return {
      asOf: this.oldest,
      stale: this.anyStale,
      cached: this.responses > 0 && this.fromCache === this.responses
    };
  }

  private note<T>(response: VrmResponse<T>): VrmResponse<T> {
    this.responses += 1;
    if (response.cached) this.fromCache += 1;
    if (response.stale) this.anyStale = true;
    this.oldest = this.oldest === undefined ? response.asOf : Math.min(this.oldest, response.asOf);
    return response;
  }
}
