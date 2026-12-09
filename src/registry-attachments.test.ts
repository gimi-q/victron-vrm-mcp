import { fc, test as propTest } from "@fast-check/vitest";
import { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { ERAS, TRANSPORTS, connect } from "../test/support/clients.js";
import { createLogger } from "./log.js";
import {
  ATTACHMENT_URI,
  AttachmentError,
  base64Length,
  splitAttachments,
  toBase64,
  toResourceBlock,
  withAttachments
} from "./registry-attachments.js";
import { createToolHost, defineTool, finalizeTools, registerVrmTool, toolErrorOf } from "./registry.js";
import type { VrmClient } from "./vrm/http.js";

const BYTES = Uint8Array.from({ length: 300 }, (_, index) => (index * 37) % 256);
const URI = "vrm-report://219742/vrm-219742-kwh-2026-12-06-2026-12-07.xlsx";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

describe("withAttachments", () => {
  it("wraps a value and its files; splitAttachments takes them apart again", () => {
    const wrapped = withAttachments({ a: 1 }, [{ uri: URI, mimeType: XLSX, bytes: BYTES }]);
    expect(splitAttachments(wrapped)).toEqual({
      value: { a: 1 },
      attachments: [{ uri: URI, mimeType: XLSX, bytes: BYTES }]
    });
  });

  it("treats anything unwrapped as a value without files", () => {
    for (const value of [{ a: 1 }, null, 3, "x", [1], { value: 1, attachments: [] }]) {
      expect(splitAttachments(value)).toEqual({ value, attachments: [] });
    }
  });

  it.each(["vrm-report://1/a.xlsx", "x://host", "a+b.c-d://h/p_q~r/s.t"])("accepts the plain uri %s", (uri) => {
    expect(ATTACHMENT_URI.test(uri)).toBe(true);
    expect(splitAttachments(withAttachments({}, [{ uri, mimeType: "text/csv", bytes: BYTES }])).attachments).toEqual([
      { uri, mimeType: "text/csv", bytes: BYTES }
    ]);
  });

  it.each([
    "vrm-report://1/a.xlsx?token=abc",
    "vrm-report://1/a.xlsx#x",
    "vrm-report://user:secret@1/a.xlsx",
    "vrm-report://1/a%20b.xlsx",
    "vrm-report://1/a b.xlsx",
    "vrm-report://1//a.xlsx",
    "vrm-report://1/a.xlsx/",
    "vrm-report:/1/a.xlsx",
    "Vrm://1/a",
    "1vrm://1/a",
    "//1/a",
    " vrm-report://1/a",
    "vrm-report://1/a\n"
  ])("rejects the uri %j (no query, fragment, credentials, escapes or blanks)", (uri) => {
    expect(ATTACHMENT_URI.test(uri)).toBe(false);
    expect(() => withAttachments({}, [{ uri, mimeType: "text/csv", bytes: BYTES }])).toThrow(AttachmentError);
  });

  it("rejects a malformed MIME type and quotes at most 80 characters of a bad value", () => {
    for (const mimeType of ["xlsx", "text/", "/csv", "text/csv; charset=utf-8", "Text/csv"]) {
      expect(() => withAttachments({}, [{ uri: URI, mimeType, bytes: BYTES }])).toThrow(
        /^invalid attachment MIME type /
      );
    }
    const long = `x${"y".repeat(200)}`;
    expect(() => withAttachments({}, [{ uri: long, mimeType: XLSX, bytes: BYTES }])).toThrow(
      `invalid attachment uri ${JSON.stringify(long.slice(0, 80))}`
    );
    expect(() => withAttachments({}, [{ uri: URI, mimeType: long, bytes: BYTES }])).toThrow(
      `invalid attachment MIME type ${JSON.stringify(long.slice(0, 80))}`
    );
    expect(new AttachmentError("x").name).toBe("AttachmentError");
  });
});

describe("base64", () => {
  it("matches the platform encoding, across chunk boundaries", () => {
    expect(toBase64(new Uint8Array())).toBe("");
    expect(toBase64(new TextEncoder().encode("Man"))).toBe("TWFu");
    const big = Uint8Array.from({ length: 0x8000 * 2 + 7 }, (_, index) => (index * 31) % 256);
    expect(toBase64(big)).toBe(btoa(Array.from(big, (byte) => String.fromCharCode(byte)).join("")));
  });

  propTest.prop([fc.uint8Array({ maxLength: 2000 })])("round-trips, and base64Length predicts its size", (bytes) => {
    const text = toBase64(bytes);
    expect(text.length).toBe(base64Length(bytes.byteLength));
    expect(Uint8Array.from(atob(text), (char) => char.charCodeAt(0))).toEqual(bytes);
  });

  it("builds an embedded resource block", () => {
    expect(toResourceBlock({ uri: URI, mimeType: XLSX, bytes: BYTES })).toEqual({
      type: "resource",
      resource: { uri: URI, mimeType: XLSX, blob: toBase64(BYTES) }
    });
  });
});

const unusedVrm: VrmClient = {
  demo: false,
  request: () => Promise.reject(new Error("unused")),
  getJson: () => Promise.reject(new Error("unused"))
};

function server(maxOutputBytes = 100_000, files = [{ uri: URI, mimeType: XLSX, bytes: BYTES }]) {
  const mcp = new McpServer({ name: "t", version: "0" });
  const host = createToolHost(mcp, {
    config: { maxOutputBytes, exposePii: false, locationPrecision: "none" },
    vrm: unusedVrm,
    logger: createLogger({ level: "silent" }),
    now: () => Date.UTC(2026, 11, 7)
  });
  const description =
    "Get a test report file for one site, at most 1 file per call. Use it only in tests of the attachment path of the registry.";
  registerVrmTool(
    host,
    defineTool({
      name: "vrm_get_test_file",
      title: "Get test file",
      toolset: "core",
      description,
      input: z.strictObject({ attach: z.boolean().describe("Attach the file") }),
      output: z.object({ name: z.string(), uri: z.string().nullable() }),
      handler: (args) =>
        Promise.resolve(
          args.attach
            ? withAttachments({ name: "report.xlsx", uri: files[0]?.uri ?? null }, files)
            : { name: "report.xlsx", uri: null }
        )
    })
  );
  finalizeTools(host, { toolsets: ["core"], tools: undefined, readOnly: true });
  return mcp;
}

async function callTool(
  mcp: McpServer,
  attach: boolean,
  era: (typeof ERAS)[number] = "modern",
  transport: (typeof TRANSPORTS)[number] = "http"
) {
  const { client, close } = await connect(() => mcp, era, transport);
  try {
    return await client.callTool({ name: "vrm_get_test_file", arguments: { attach } });
  } finally {
    await close();
  }
}

describe("attachments through the registry", () => {
  const cases = ERAS.flatMap((era) => TRANSPORTS.map((transport) => [era, transport] as const));

  it.each(cases)("a %s client over %s receives the file as a resource block after the text", async (era, transport) => {
    const result = await callTool(server(), true, era, transport);
    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(2);
    expect(result.content[0]).toEqual({ type: "text", text: JSON.stringify(result.structuredContent) });
    expect(result.content[1]).toEqual({
      type: "resource",
      resource: { uri: URI, mimeType: XLSX, blob: toBase64(BYTES) }
    });
    const blob = (result.content[1] as { resource: { blob: string } }).resource.blob;
    expect(Uint8Array.from(atob(blob), (char) => char.charCodeAt(0))).toEqual(BYTES);
    expect(JSON.stringify(result.structuredContent)).not.toContain(blob);
    expect(result.structuredContent).toEqual({
      data: { name: "report.xlsx", uri: URI },
      meta: { demo: false, asOf: "2026-12-07T00:00:00.000Z", stale: false, cached: false }
    });
  });

  it("leaves results without attachments exactly as before (one text block)", async () => {
    const result = await callTool(server(), false);
    expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.structuredContent) }]);
  });

  it("counts the base64 size of attachments against the budget: exactly the budget passes, one byte less fails", async () => {
    const text = (await callTool(server(), true)).content[0] as { text: string };
    const size = new TextEncoder().encode(text.text).byteLength + base64Length(BYTES.byteLength);
    const exact = await callTool(server(size), true);
    expect(exact.isError).toBeUndefined();
    expect(exact.content).toHaveLength(2);
    const over = await callTool(server(size - 1), true);
    expect(over.isError).toBe(true);
    expect(over.content).toHaveLength(2);
    expect(over.content.every((block) => block.type === "text")).toBe(true);
    expect(toolErrorOf(over)).toMatchObject({
      code: "output_too_large",
      message: `The result is ${size} bytes (400 of them in 1 attached file(s), base64), over the ${size - 1} byte output budget`,
      retryable: false
    });
  });

  it("does not mention files in the budget error of a result without them", async () => {
    const over = await callTool(server(50), false);
    expect(toolErrorOf(over)?.message).toMatch(/^The result is \d+ bytes, over the 50 byte output budget$/);
  });

  it("sends several files in order", async () => {
    const files = [
      { uri: "vrm-report://1/a.csv", mimeType: "text/csv", bytes: new Uint8Array([65]) },
      { uri: "vrm-report://1/b.csv", mimeType: "text/csv", bytes: new Uint8Array([66]) }
    ];
    const result = await callTool(server(100_000, files), true);
    expect(result.content.slice(1).map((block) => (block as { resource: { uri: string } }).resource.uri)).toEqual([
      "vrm-report://1/a.csv",
      "vrm-report://1/b.csv"
    ]);
  });
});
