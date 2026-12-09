/**
 * Reads the operations of a pinned OpenAPI document. The VRM v2 spec is split over many files:
 * the root lists each path as `$ref: '../Commands/.../XCommand.yaml'`, optionally with a JSON
 * pointer (`...yaml#/components/operations`). Only path items are resolved here; schemas and
 * parameters are not needed for the coverage matrix.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parse } from "yaml";

export type ApiName = "vrm" | "reports";

export const HTTP_METHODS = ["get", "put", "post", "delete", "patch", "head", "options", "trace"] as const;
export type HttpMethod = Uppercase<(typeof HTTP_METHODS)[number]>;

export interface SpecOperation {
  readonly api: ApiName;
  readonly method: HttpMethod;
  readonly path: string;
  readonly operationId: string | undefined;
  readonly summary: string;
  readonly deprecated: boolean;
}

export type ReadFile = (file: string) => string;

const readUtf8: ReadFile = (file) => readFileSync(file, "utf8");

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Follows an RFC 6901 JSON pointer ("#/a/b", "" for the whole document). */
export function followPointer(document: unknown, pointer: string): unknown {
  if (pointer !== "" && !pointer.startsWith("/")) throw new Error(`Invalid JSON pointer #${pointer}`);
  let node = document;
  for (const raw of pointer.split("/").slice(1)) {
    const key = raw.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!isObject(node) || !Object.hasOwn(node, key)) {
      throw new Error(`JSON pointer #${pointer} does not resolve (missing "${key}")`);
    }
    node = node[key];
  }
  return node;
}

/** Resolves a path item that may be a `$ref` to another file and/or a pointer into it. */
function resolvePathItem(item: unknown, rootFile: string, root: unknown, read: ReadFile): Json {
  let resolved = item;
  if (isObject(item) && typeof item.$ref === "string") {
    const hash = item.$ref.indexOf("#");
    const file = hash < 0 ? item.$ref : item.$ref.slice(0, hash);
    const pointer = hash < 0 ? "" : item.$ref.slice(hash + 1);
    const target = file === "" ? root : (parse(read(resolve(dirname(rootFile), file))) as unknown);
    resolved = followPointer(target, pointer);
  }
  if (!isObject(resolved)) throw new Error(`path item in ${rootFile} is not an object`);
  return resolved;
}

const text = (value: unknown): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");

/** Every operation of the document at `rootFile`, in document order. */
export function loadOperations(rootFile: string, api: ApiName, read: ReadFile = readUtf8): SpecOperation[] {
  const root = parse(read(rootFile)) as unknown;
  const paths = isObject(root) ? root.paths : undefined;
  if (!isObject(paths)) throw new Error(`${rootFile} has no paths object`);
  const operations: SpecOperation[] = [];
  for (const [path, rawItem] of Object.entries(paths)) {
    const item = resolvePathItem(rawItem, rootFile, root, read);
    for (const method of HTTP_METHODS) {
      const operation = item[method];
      if (!isObject(operation)) continue;
      operations.push({
        api,
        method: method.toUpperCase() as HttpMethod,
        path,
        operationId: typeof operation.operationId === "string" ? operation.operationId : undefined,
        summary: text(operation.summary),
        deprecated: operation.deprecated === true
      });
    }
  }
  return operations;
}
