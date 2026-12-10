import { CLIENT_CAPABILITIES_META_KEY, PROTOCOL_VERSION_META_KEY } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { interactionFrom } from "./interaction.js";
import type { InteractionSource } from "./interaction.js";

function source(overrides: Partial<InteractionSource> = {}): InteractionSource {
  return {
    requestState: () => undefined,
    connectionCapabilities: () => undefined,
    elicitInput: vi.fn(() => Promise.resolve({ action: "cancel" as const })),
    ...overrides
  };
}

const modern = (capabilities: unknown) => ({
  envelope: { [PROTOCOL_VERSION_META_KEY]: "2026-07-28", [CLIENT_CAPABILITIES_META_KEY]: capabilities }
});

describe("interactionFrom", () => {
  it("treats a request with a protocol version in its envelope as modern, and reads its capabilities", () => {
    const connection = vi.fn(() => ({ elicitation: {} }));
    const view = interactionFrom(
      source({ ...modern({ elicitation: { form: {} } }), connectionCapabilities: connection })
    );
    expect(view.modern).toBe(true);
    expect(view.canElicit).toBe(true);
    expect(connection).not.toHaveBeenCalled();
    expect(interactionFrom(source(modern({}))).canElicit).toBe(false);
    expect(interactionFrom(source(modern(undefined))).canElicit).toBe(false);
  });

  it("treats anything else as legacy and reads the connection's capabilities", () => {
    for (const envelope of [undefined, {}, { [CLIENT_CAPABILITIES_META_KEY]: { elicitation: {} } }]) {
      const view = interactionFrom(source({ envelope, connectionCapabilities: () => ({ elicitation: { form: {} } }) }));
      expect(view.modern).toBe(false);
      expect(view.canElicit).toBe(true);
    }
  });

  it.each([
    [{ elicitation: {} }, true],
    [{ elicitation: { form: {} } }, true],
    [{ elicitation: { form: {}, url: {} } }, true],
    [{ elicitation: { url: {} } }, false],
    [{ elicitation: null }, false],
    [{ elicitation: true }, false],
    [{ sampling: {} }, false],
    [{}, false],
    [null, false],
    [undefined, false],
    ["elicitation", false]
  ])("capabilities %j can ask: %s", (capabilities, can) => {
    expect(interactionFrom(source({ connectionCapabilities: () => capabilities as never })).canElicit).toBe(can);
    expect(interactionFrom(source(modern(capabilities))).canElicit).toBe(can);
  });

  it("passes the answers and a string requestState through, and nothing else", () => {
    const responses = { approval: { action: "accept" } };
    const view = interactionFrom(source({ inputResponses: responses, requestState: () => "abc" }));
    expect(view.inputResponses).toBe(responses);
    expect(view.requestState).toBe("abc");
    expect(interactionFrom(source({ requestState: () => ({ decoded: true }) })).requestState).toBeUndefined();
    expect(interactionFrom(source()).inputResponses).toBeUndefined();
  });

  it("reads nothing until asked, so read-only tools never touch the approval parts", () => {
    const requestState = vi.fn(() => "s");
    const connectionCapabilities = vi.fn(() => undefined);
    interactionFrom(source({ requestState, connectionCapabilities }));
    expect(requestState).not.toHaveBeenCalled();
    expect(connectionCapabilities).not.toHaveBeenCalled();
  });

  it("asks with the given timeout", async () => {
    const elicitInput = vi.fn(() => Promise.resolve({ action: "accept" as const, content: { approve: true } }));
    const params = {
      mode: "form" as const,
      message: "m",
      requestedSchema: { type: "object" as const, properties: {} }
    };
    expect(await interactionFrom(source({ elicitInput })).elicit(params, 1234)).toEqual({
      action: "accept",
      content: { approve: true }
    });
    expect(elicitInput).toHaveBeenCalledWith(params, { timeout: 1234 });
  });
});
