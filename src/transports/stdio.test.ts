import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { connectStdio } from "../../test/support/clients.js";
import { testServer } from "../../test/support/server.js";
import { startStdio } from "./stdio.js";

describe("startStdio", () => {
  it("serves a client over the given streams", async () => {
    const { client, close } = await connectStdio(testServer().factory, "legacy");
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("vrm_get_user_me");
    await close();
  });

  it("accepts an onerror callback and answers raw JSON-RPC lines", async () => {
    const errors: Error[] = [];
    const input = new PassThrough();
    const output = new PassThrough();
    const written: string[] = [];
    output.on("data", (chunk: Buffer) => written.push(chunk.toString()));
    const handle = startStdio(testServer().factory, { input, output, onerror: (error) => errors.push(error) });
    input.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "raw", version: "0" } } })}\n`
    );
    for (let i = 0; i < 50 && !written.join("").includes("\n"); i++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    await handle.close();
    // stdout carries JSON-RPC only: exactly one line, the initialize response.
    const lines = written.join("").split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[1]).toBe("");
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      jsonrpc: "2.0",
      id: 1,
      result: { protocolVersion: "2025-11-25" }
    });
    expect(errors).toEqual([]);
  });

  it("reports transport errors to the onerror callback", async () => {
    const errors: Error[] = [];
    const input = new PassThrough();
    const handle = startStdio(testServer().factory, {
      input,
      output: new PassThrough(),
      onerror: (error) => errors.push(error)
    });
    const boom = new Error("stdin broke");
    input.emit("error", boom);
    await handle.close();
    expect(errors).toEqual([boom]);
  });

  it("tolerates a transport error without an onerror callback", async () => {
    const input = new PassThrough();
    const handle = startStdio(testServer().factory, { input, output: new PassThrough() });
    expect(() => input.emit("error", new Error("stdin broke"))).not.toThrow();
    await handle.close();
  });

  // Before, giving only one stream silently dropped it and served the process's stdin and stdout.
  it("uses the one stream it is given and the process's stdout for the other", async () => {
    const written: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      written.push(chunk.toString());
      return true;
    });
    const input = new PassThrough();
    const handle = startStdio(testServer().factory, { input });
    try {
      input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 9, method: "ping" })}\n`);
      await vi.waitFor(() => {
        expect(written.join("")).toContain('"id":9');
      });
    } finally {
      await handle.close();
      write.mockRestore();
    }
    expect(JSON.parse(written.join("").trim())).toEqual({ jsonrpc: "2.0", id: 9, result: {} });
  });

  it("writes to the one output stream it is given and reads the process's stdin", async () => {
    const output = new PassThrough();
    const written: string[] = [];
    output.on("data", (chunk: Buffer) => written.push(chunk.toString()));
    const handle = startStdio(testServer().factory, { output });
    try {
      process.stdin.emit("data", Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping" })}\n`));
      await vi.waitFor(() => {
        expect(written.join("")).toContain('"id":8');
      });
    } finally {
      await handle.close();
    }
  });

  it("defaults to the process's stdin and stdout", async () => {
    const written: string[] = [];
    const write = vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      written.push(chunk.toString());
      return true;
    });
    const handle = startStdio(testServer().factory);
    try {
      process.stdin.emit("data", Buffer.from(`${JSON.stringify({ jsonrpc: "2.0", id: 7, method: "ping" })}\n`));
      await vi.waitFor(() => {
        expect(written.join("")).toContain('"id":7');
      });
    } finally {
      await handle.close();
      write.mockRestore();
    }
    expect(JSON.parse(written.join("").trim())).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
  });
});
