import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { followPointer, loadOperations } from "../../scripts/lib/openapi.js";

const ROOT = join(import.meta.dirname, "..", "..");

/** An in-memory file system for loadOperations; paths are absolute. */
function files(entries: Record<string, string>) {
  return (file: string) => {
    const text = entries[file];
    if (text === undefined) throw new Error(`unexpected read of ${file}`);
    return text;
  };
}

describe("followPointer", () => {
  const doc = { a: { "b/c": { "d~e": 1 } }, list: [1] };

  it("returns the whole document for an empty pointer", () => {
    expect(followPointer(doc, "")).toBe(doc);
  });

  it("decodes ~1 to / and ~0 to ~", () => {
    expect(followPointer(doc, "/a/b~1c/d~0e")).toBe(1);
  });

  it("names the missing key when a pointer does not resolve", () => {
    expect(() => followPointer(doc, "/a/nope")).toThrow('JSON pointer #/a/nope does not resolve (missing "nope")');
  });

  it("does not index into arrays or primitives", () => {
    expect(() => followPointer(doc, "/list/0")).toThrow('(missing "0")');
    expect(() => followPointer(doc, "/a/b~1c/d~0e/x")).toThrow('(missing "x")');
  });

  it("rejects a pointer that does not start with a slash", () => {
    expect(() => followPointer(doc, "a")).toThrow("Invalid JSON pointer #a");
  });

  it("does not index into strings", () => {
    expect(() => followPointer({ s: "abc" }, "/s/0")).toThrow('(missing "0")');
  });

  it("does not resolve inherited properties", () => {
    expect(() => followPointer(doc, "/toString")).toThrow('(missing "toString")');
  });
});

describe("loadOperations", () => {
  const root = "/spec/docs/openapi.yaml";

  it("reads inline path items, file refs, file refs with a pointer and local refs, in document order", () => {
    const read = files({
      [root]: [
        "paths:",
        "  /inline:",
        "    get:",
        "      operationId: inline-get",
        '      summary: "  Inline   summary\\n\\t on two lines "',
        "    parameters: []",
        "  /file:",
        "    $ref: '../Commands/File.yaml'",
        "  /pointer:",
        "    $ref: '../Commands/Ops.yaml#/components/operations'",
        "  /local:",
        "    $ref: '#/x-shared/item'",
        "x-shared:",
        "  item:",
        "    delete:",
        "      summary: Local",
        "      deprecated: 'yes'"
      ].join("\n"),
      "/spec/Commands/File.yaml": "post:\n  summary: Post\n  deprecated: true\nget:\n  summary: Get\n",
      "/spec/Commands/Ops.yaml": "components:\n  operations:\n    patch:\n      operationId: p\n"
    });
    expect(loadOperations(root, "vrm", read)).toEqual([
      {
        api: "vrm",
        method: "GET",
        path: "/inline",
        operationId: "inline-get",
        summary: "Inline summary on two lines",
        deprecated: false
      },
      { api: "vrm", method: "GET", path: "/file", operationId: undefined, summary: "Get", deprecated: false },
      { api: "vrm", method: "POST", path: "/file", operationId: undefined, summary: "Post", deprecated: true },
      { api: "vrm", method: "PATCH", path: "/pointer", operationId: "p", summary: "", deprecated: false },
      { api: "vrm", method: "DELETE", path: "/local", operationId: undefined, summary: "Local", deprecated: false }
    ]);
  });

  it("orders the methods of one path item as HTTP_METHODS does", () => {
    const methods = ["trace", "options", "head", "patch", "delete", "post", "put", "get"];
    const read = files({ [root]: `paths:\n  /x:\n${methods.map((m) => `    ${m}: {}`).join("\n")}\n` });
    expect(loadOperations(root, "reports", read).map((op) => op.method)).toEqual([
      "GET",
      "PUT",
      "POST",
      "DELETE",
      "PATCH",
      "HEAD",
      "OPTIONS",
      "TRACE"
    ]);
  });

  it("keeps only string operation ids", () => {
    const read = files({ [root]: "paths:\n  /x:\n    get:\n      operationId: 7\n" });
    expect(loadOperations(root, "vrm", read)[0]?.operationId).toBeUndefined();
  });

  it("skips method keys that are not objects", () => {
    const read = files({ [root]: "paths:\n  /x:\n    get: 1\n    post: [1]\n    put: {}\n" });
    expect(loadOperations(root, "vrm", read).map((op) => op.method)).toEqual(["PUT"]);
  });

  it("fails on a document without paths", () => {
    expect(() => loadOperations(root, "vrm", files({ [root]: "openapi: 3.1.0\n" }))).toThrow(
      `${root} has no paths object`
    );
    expect(() => loadOperations(root, "vrm", files({ [root]: "- 1\n" }))).toThrow("has no paths object");
    expect(() => loadOperations(root, "vrm", files({ [root]: "paths: [1]\n" }))).toThrow("has no paths object");
    expect(() => loadOperations(root, "vrm", files({ [root]: "paths: text\n" }))).toThrow("has no paths object");
  });

  it("fails on a path item that is not an object", () => {
    expect(() => loadOperations(root, "vrm", files({ [root]: "paths:\n  /x: 3\n" }))).toThrow(
      `path item in ${root} is not an object`
    );
    const viaRef = files({ [root]: "paths:\n  /x:\n    $ref: '#/v'\nv: [1]\n" });
    expect(() => loadOperations(root, "vrm", viaRef)).toThrow("is not an object");
  });

  it("reads the pinned official specs from disk by default", () => {
    const vrm = loadOperations(join(ROOT, "spec/vrm-api/docs/openapi.yaml"), "vrm");
    const reports = loadOperations(join(ROOT, "spec/reports-api/openapi.yaml"), "reports");
    expect(vrm.length).toBe(59);
    expect(vrm).toContainEqual({
      api: "vrm",
      method: "GET",
      path: "/users/me",
      operationId: "users/me",
      summary: "Basic information about logged in user",
      deprecated: false
    });
    expect(vrm.find((op) => op.path === "/installations/{idSite}/data-download")?.deprecated).toBe(true);
    expect(reports.map((op) => `${op.method} ${op.path}`)).toEqual([
      "GET /health",
      "GET /download",
      "POST /production-report",
      "POST /alarms-report"
    ]);
  });
});
