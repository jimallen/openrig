import { validateGraph } from "../domain/edg/edg-validator.js";
import { GRAPH_ID_PATTERN, STEP_ID_PATTERN } from "../domain/edg/edg-types.js";
import { isFallbackCause } from "../domain/edg/edg-fallback-cause.js";
import { timeTextOf } from "../domain/time-values.js";
import type { EdgGraphSnapshot } from "../domain/edg/edg-snapshot.js";
import type { ExecutionStatus, GraphScope, GraphStatus, StoredEdgCertificate, StoredEdgExecution, StoredEdgGraph } from "../domain/edg/edg-graph-store.js";

export const GRAPH_BODY_MAX_BYTES: number = 2 * 1024 * 1024;
export const GRAPH_SNAPSHOT_MAX_RECORDS: number = 1024;
export class GraphInputError extends Error {}
function fail(): never { throw new GraphInputError("Invalid graph snapshot."); }
function object(v: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return fail();
  const r = v as Record<string, unknown>;
  if (Object.keys(r).some(k => !fields.includes(k)) || fields.some(k => !(k in r))) return fail();
  return r;
}
function text(v: unknown, max = 512): string {
  if (typeof v !== "string" || v.length === 0 || Buffer.byteLength(v, "utf8") > max) return fail();
  return v;
}
function hash(v: unknown): string {
  const value = text(v,64);
  return /^[0-9a-f]{64}$/.test(value) ? value : fail();
}
function maybeText(v: unknown, max = 512): string | null { return v === null ? null : text(v,max); }
function tail(v: unknown, max: number): string | null {
  if (v === null) return null;
  if (typeof v !== "string" || Buffer.byteLength(v,"utf8") > max) return fail();
  return v;
}
function integer(v: unknown, min: number): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) return fail();
  return v;
}
function objectWithOptional(v: unknown, required: readonly string[], optional: readonly string[]): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return fail();
  const r = v as Record<string, unknown>;
  if (Object.keys(r).some(k => !required.includes(k) && !optional.includes(k)) || required.some(k => !(k in r))) return fail();
  return r;
}
function maybeBoolean(v: unknown): boolean | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "boolean") return fail();
  return v;
}
function choice<T extends string>(v: unknown, values: readonly T[]): T {
  const found = values.find(x => x === v);
  return found ?? fail();
}
function records(v: unknown): unknown[] {
  if (!Array.isArray(v) || v.length > GRAPH_SNAPSHOT_MAX_RECORDS) return fail();
  return v as unknown[];
}
const graphFields = ["graphId","graphHash","scope","rigId","ownerSession","workflowInstanceId","rootQitemId","specJson","status","createdAt","updatedAt"];
const optionalGraphFields = ["codeMode","fallbackCause"];
const executionFields = ["executionId","graphId","nodeId","attempt","status","exitCode","stdoutTail","stderrTail","spillPath","receiptHash","startedAt","finishedAt"];
const certificateFields = ["certId","graphId","graphHash","nodeId","predReceiptHashesJson","exactArgsHash","receiptHash","bypassedBoundary","selectorKind","selectorTokens","createdAt"];
const scopes: readonly GraphScope["kind"][] = ["in_seat","workflow","queue_continuation"];
const graphStatuses: readonly GraphStatus["kind"][] = ["active","completed","aborted_fallback","failed"];
const executionStatuses: readonly ExecutionStatus["kind"][] = ["running","ok","failed","skipped","timeout"];

/** workspaces-q082e: a fallback cause is admitted only on an "aborted_fallback" graph and only from the known set; absent or null there
 *  is an older reporter, kept as no cause (read as "unknown"). A cause on any other status is refused, never dropped. */
function graphStatusOf(status: unknown, cause: unknown): GraphStatus {
  const kind = choice(status, graphStatuses);
  if (cause === undefined || cause === null) return { kind };
  if (kind !== "aborted_fallback" || !isFallbackCause(cause)) return fail();
  return { kind, cause };
}

export interface ParsedGraphSnapshotInput {
  readonly snapshot: EdgGraphSnapshot;
  /** True when the HTTP body explicitly included `graph.codeMode` (vs omitted for daemon resolution). */
  readonly codeModeExplicit: boolean;
}

/** Validate the same graph specification Layer 1 accepts, without admitting extra fields or uncapped receipt tails. */
export function parseGraphSnapshotInput(value: unknown): ParsedGraphSnapshotInput {
  const root = object(value,["graph","executions","certificates"]);
  const g = objectWithOptional(root["graph"], graphFields, optionalGraphFields);
  const codeModeExplicit = "codeMode" in g;
  const codeMode = maybeBoolean(g["codeMode"]);
  const graphId = text(g["graphId"],64);
  if (!GRAPH_ID_PATTERN.test(graphId)) return fail();
  const specJson = text(g["specJson"],GRAPH_BODY_MAX_BYTES);
  let parsed: unknown;
  try { parsed = JSON.parse(specJson); } catch { return fail(); }
  const checked = validateGraph(parsed);
  if (!checked.ok || (checked.spec.graphId !== undefined && checked.spec.graphId !== graphId) || checked.spec.graphHash !== g["graphHash"]) return fail();
  const graph: StoredEdgGraph = { graphId, graphHash: hash(g["graphHash"]), scope: { kind: choice(g["scope"],scopes) },
    rigId: maybeText(g["rigId"]), ownerSession: maybeText(g["ownerSession"]), workflowInstanceId: maybeText(g["workflowInstanceId"]),
    rootQitemId: maybeText(g["rootQitemId"]), specJson, status: graphStatusOf(g["status"], g["fallbackCause"]),
    codeMode,
    createdAt: timeTextOf(text(g["createdAt"],128)), updatedAt: timeTextOf(text(g["updatedAt"],128)) };
  const nodeIds = new Set(checked.spec.steps.map(step => step.id.toString()));
  const executions: StoredEdgExecution[] = records(root["executions"]).map(v => {
    const e = object(v,executionFields); const nodeId = text(e["nodeId"],64);
    if (!STEP_ID_PATTERN.test(nodeId) || !nodeIds.has(nodeId) || e["graphId"] !== graphId) return fail();
    return { executionId: text(e["executionId"]), graphId, nodeId, attempt: integer(e["attempt"],1), status: { kind: choice(e["status"],executionStatuses) },
      exitCode: e["exitCode"] === null ? null : integer(e["exitCode"],Number.MIN_SAFE_INTEGER), stdoutTail: tail(e["stdoutTail"],checked.spec.limits.maxOutputBytes),
      stderrTail: tail(e["stderrTail"],checked.spec.limits.maxOutputBytes), spillPath: maybeText(e["spillPath"],4096), receiptHash: hash(e["receiptHash"]),
      startedAt: timeTextOf(text(e["startedAt"],128)), finishedAt: e["finishedAt"] === null ? null : timeTextOf(text(e["finishedAt"],128)) };
  });
  const certificates: StoredEdgCertificate[] = records(root["certificates"]).map(v => {
    const c = object(v,certificateFields); const nodeId = text(c["nodeId"],64);
    if (!nodeIds.has(nodeId) || c["graphId"] !== graphId || c["graphHash"] !== graph.graphHash) return fail();
    const selectorKind = choice(c["selectorKind"],["deterministic","jev"] as const);
    const tokens = c["selectorTokens"] === "unmeasured" ? { kind: "unmeasured" as const } : { kind: "measured" as const, value: integer(c["selectorTokens"],0) };
    const pred = text(c["predReceiptHashesJson"],GRAPH_BODY_MAX_BYTES);
    let hashes: unknown; try { hashes = JSON.parse(pred); } catch { return fail(); }
    if (!Array.isArray(hashes) || hashes.some(x => typeof x !== "string" || !/^[0-9a-f]{64}$/.test(x))) return fail();
    return { certId: hash(c["certId"]), graphId, graphHash: graph.graphHash, nodeId, predReceiptHashesJson: pred,
      exactArgsHash: hash(c["exactArgsHash"]), receiptHash: hash(c["receiptHash"]), bypassedBoundary: { kind: choice(c["bypassedBoundary"],["in_seat_turn","daemon_workflow_step","seat_wakeup"] as const) },
      selectorKind: { kind: selectorKind }, selectorTokens: tokens, createdAt: timeTextOf(text(c["createdAt"],128)) };
  });
  return { snapshot: { graph, executions, certificates }, codeModeExplicit };
}

export function graphSnapshotOf(value: unknown): EdgGraphSnapshot {
  return parseGraphSnapshotInput(value).snapshot;
}
