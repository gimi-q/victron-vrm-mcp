/**
 * The coverage matrix: every documented operation gets exactly one status.
 * - covered: at least one registered tool reaches it (see tool-routes.ts)
 * - excluded: deliberately not exposed, with the reason (coverage-policy.ts, or the read-only rule)
 * - not-yet: a read operation nobody has built a tool for
 *
 * Read operations are GETs, the POSTs that src/vrm/routes.ts declares as read-safe (lookups and
 * report generators) and POSTs that the policy marks "not-yet" (read candidates such as a
 * download). Every other operation changes data in VRM. It is covered only when the route table
 * declares it a write route and a write tool reaches it (the opt-in write tier, ADR-012);
 * otherwise it is excluded by the read-only rule (ADR-004). A tool that reaches any other write
 * is a bug, so building the matrix fails instead of reporting it as coverage.
 */
import { pathsMatch } from "./tool-routes.js";
import type { ApiName, SpecOperation } from "./openapi.js";
import type { Endpoint, Host } from "./tool-routes.js";

export type Status = "covered" | "excluded" | "not-yet";

export interface PolicyRule {
  readonly status: "excluded" | "not-yet";
  readonly reason: string;
}

/** Keyed by `operationKey()`: "<api> <METHOD> <path>". */
export type Policy = Readonly<Record<string, PolicyRule>>;

export const WRITE_REASON = "Changes data in VRM and is not part of the opt-in write tier (ADR-004, ADR-012).";

export interface MatrixRow {
  readonly operation: SpecOperation;
  readonly read: boolean;
  readonly status: Status;
  readonly tools: readonly string[];
  readonly reason: string | undefined;
}

export interface OutsideCall {
  readonly tool: string;
  readonly endpoint: Endpoint;
}

export interface Matrix {
  readonly rows: readonly MatrixRow[];
  /** Calls to operations that are not in the pinned spec (removed or undocumented). */
  readonly outside: readonly OutsideCall[];
  /** Registered tools for which the analysis found no VRM operation. */
  readonly withoutOperations: readonly string[];
}

export interface MatrixInput {
  readonly operations: readonly SpecOperation[];
  /** Endpoints per registered tool. */
  readonly usage: ReadonlyMap<string, readonly Endpoint[]>;
  /** Every non-internal read route of the request core (src/vrm/routes.ts). */
  readonly routes: readonly Endpoint[];
  /** The write routes of the request core, sent only by the write gate (ADR-012). */
  readonly writes: readonly Endpoint[];
  readonly policy: Policy;
}

const HOST_OF: Readonly<Record<ApiName, Host>> = { vrm: "api", reports: "reports" };

export const operationKey = (operation: Pick<SpecOperation, "api" | "method" | "path">) =>
  `${operation.api} ${operation.method} ${operation.path}`;

export function endpointMatches(endpoint: Endpoint, operation: SpecOperation): boolean {
  return (
    endpoint.host === HOST_OF[operation.api] &&
    endpoint.method === operation.method &&
    pathsMatch(endpoint.path, operation.path)
  );
}

/** GETs, and POSTs the route table declares (read-safe lookups and report generators). */
export function isReadOperation(operation: SpecOperation, routes: readonly Endpoint[]): boolean {
  return operation.method === "GET" || routes.some((route) => endpointMatches(route, operation));
}

function classify(operation: SpecOperation, input: MatrixInput): MatrixRow {
  const rule = input.policy[operationKey(operation)];
  // A "not-yet" policy entry declares a POST a read candidate (for example a download).
  const read = isReadOperation(operation, input.routes) || rule?.status === "not-yet";
  const tools = [...input.usage]
    .filter(([, endpoints]) => endpoints.some((endpoint) => endpointMatches(endpoint, operation)))
    .map(([tool]) => tool)
    .sort();
  if (tools.length > 0) {
    if (!read && !input.writes.some((route) => endpointMatches(route, operation))) {
      throw new Error(`${operationKey(operation)} changes data, but tools reach it: ${tools.join(", ")}`);
    }
    return { operation, read, status: "covered", tools, reason: undefined };
  }
  if (rule !== undefined) return { operation, read, status: rule.status, tools, reason: rule.reason };
  if (!read) return { operation, read, status: "excluded", tools, reason: WRITE_REASON };
  return { operation, read, status: "not-yet", tools, reason: undefined };
}

export function buildMatrix(input: MatrixInput): Matrix {
  const known = new Set(input.operations.map(operationKey));
  const stale = Object.keys(input.policy).filter((key) => !known.has(key));
  if (stale.length > 0) throw new Error(`Policy entries match no operation in the pinned spec: ${stale.join("; ")}`);
  const rows = input.operations.map((operation) => classify(operation, input));
  const outside = [...input.usage].flatMap(([tool, endpoints]) =>
    endpoints
      .filter((endpoint) => !input.operations.some((operation) => endpointMatches(endpoint, operation)))
      .map((endpoint) => ({ tool, endpoint }))
  );
  const withoutOperations = [...input.usage]
    .filter(([, endpoints]) => endpoints.length === 0)
    .map(([tool]) => tool)
    .sort();
  return { rows, outside, withoutOperations };
}

export interface Tally {
  readonly total: number;
  readonly covered: number;
  readonly excluded: number;
  readonly notYet: number;
}

export function tally(rows: readonly MatrixRow[]): Tally {
  const count = (status: Status) => rows.filter((row) => row.status === status).length;
  return { total: rows.length, covered: count("covered"), excluded: count("excluded"), notYet: count("not-yet") };
}
