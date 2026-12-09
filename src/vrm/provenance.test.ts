import { describe, expect, it } from "vitest";
import * as z from "zod";
import { RecordingVrmClient } from "./provenance.js";
import type { VrmClient, VrmRequest, VrmResponse } from "./http.js";

const response = (overrides: Partial<VrmResponse>): VrmResponse => ({
  route: "users.me",
  status: 200,
  contentType: "application/json",
  data: { ok: 1 },
  asOf: 1000,
  cached: false,
  stale: false,
  bytes: 8,
  ...overrides
});

function inner(responses: VrmResponse[], demo = false): VrmClient {
  return {
    demo,
    request: <T>(_request: VrmRequest) => Promise.resolve(responses.shift() as VrmResponse<T>),
    getJson: <S extends z.ZodType>(_request: VrmRequest, schema: S) => {
      const next = responses.shift() as VrmResponse;
      return Promise.resolve({ ...next, data: schema.parse(next.data) });
    }
  };
}

describe("RecordingVrmClient", () => {
  it("reports nothing before any request", () => {
    expect(new RecordingVrmClient(inner([])).provenance()).toEqual({ asOf: undefined, stale: false, cached: false });
  });

  it("tracks the oldest asOf, any stale part and whether everything was cached", async () => {
    const client = new RecordingVrmClient(
      inner([
        response({ asOf: 3000, cached: true }),
        response({ asOf: 2000, cached: true, stale: true }),
        response({ asOf: 5000, cached: true })
      ])
    );
    await client.request({ route: "users.me" });
    expect(client.provenance()).toEqual({ asOf: 3000, stale: false, cached: true });
    await client.getJson({ route: "users.me" }, z.object({ ok: z.number() }));
    await client.request({ route: "users.me" });
    expect(client.provenance()).toEqual({ asOf: 2000, stale: true, cached: true });
  });

  it("is not cached when any response was fresh", async () => {
    const client = new RecordingVrmClient(inner([response({ cached: true }), response({ cached: false })]));
    await client.request({ route: "users.me" });
    await client.request({ route: "users.me" });
    expect(client.provenance().cached).toBe(false);
  });

  it("passes data through and exposes the demo flag", async () => {
    const client = new RecordingVrmClient(inner([response({ data: { ok: 2 } })], true));
    expect(client.demo).toBe(true);
    expect((await client.getJson({ route: "users.me" }, z.object({ ok: z.number() }))).data).toEqual({ ok: 2 });
  });
});
