import {
  GRAPH_SNAPSHOT_MAX_RECORDS,
  GRAPH_SPEC_MAX_BYTES,
  isFallbackCause,
  validateEdgSnapshot,
  type EdgGraphSnapshot,
  type ExecutionStatus,
  type GraphScope,
  type GraphStatus,
  type StoredEdgCertificate,
  type StoredEdgExecution,
  type StoredEdgGraph,
} from "../domain/edg/ports.js";
import { timeTextOf } from "../domain/time-values.js";

export { GRAPH_SNAPSHOT_MAX_RECORDS };
export const GRAPH_BODY_MAX_BYTES: number = GRAPH_SPEC_MAX_BYTES;
export class GraphInputError extends Error {}
function fail(): never { throw new GraphInputError("Invalid graph snapshot."); }
function object(v: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return fail();
  const entries = Object.entries(v);
  if (entries.length !== fields.length || entries.some(([k]) => !fields.includes(k))) return fail();
  return Object.fromEntries(entries);
}
function text(v: unknown, max = 512): string {
  if (typeof v !== "string" || v.length === 0 || Buffer.byteLength(v, "utf8") > max) return fail();
  return v;
}
function maybeText(v: unknown, max = 512): string | null { return v === null ? null : text(v, max); }
function maybeTailText(v: unknown): string | null {
  if (v === null) return null;
  if (typeof v !== "string" || Buffer.byteLength(v, "utf8") > GRAPH_BODY_MAX_BYTES) return fail();
  return v;
}
function integer(v: unknown, min: number): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min) return fail();
  return v;
}
function objectWithOptional(v: unknown, required: readonly string[], optional: readonly string[]): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return fail();
  const entries = Object.entries(v);
  if (entries.some(([k]) => !required.includes(k) && !optional.includes(k))) return fail();
  const r = Object.fromEntries(entries);
  if (required.some(k => !(k in r))) return fail();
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
function recordArray(v: unknown): unknown[] {
  if (!Array.isArray(v)) return fail();
  return v;
}
const graphFields = ["graphId", "graphHash", "scope", "rigId", "ownerSession", "workflowInstanceId", "rootQitemId", "specJson", "status", "createdAt", "updatedAt"];
const optionalGraphFields = ["codeMode", "fallbackCause"];
const executionFields = ["executionId", "graphId", "nodeId", "attempt", "status", "exitCode", "stdoutTail", "stderrTail", "spillPath", "receiptHash", "startedAt", "finishedAt"];
const certificateFields = ["certId", "graphId", "graphHash", "nodeId", "predReceiptHashesJson", "exactArgsHash", "receiptHash", "bypassedBoundary", "selectorKind", "selectorTokens", "createdAt"];
const scopes: readonly GraphScope["kind"][] = ["in_seat", "workflow", "queue_continuation"];
const graphStatuses: readonly GraphStatus["kind"][] = ["active", "completed", "aborted_fallback", "failed"];
const executionStatuses: readonly ExecutionStatus["kind"][] = ["running", "ok", "failed", "skipped", "timeout"];

/** Decode wire status + optional fallbackCause; domain invariant (cause only on aborted_fallback) is enforced in `validateEdgSnapshot`. */
function decodeGraphStatus(status: unknown, cause: unknown): GraphStatus {
  const kind = choice(status, graphStatuses);
  if (cause === undefined || cause === null) return { kind };
  if (!isFallbackCause(cause)) return fail();
  return { kind, cause };
}

export interface ParsedGraphSnapshotInput {
  readonly snapshot: EdgGraphSnapshot;
  /** True when the HTTP body explicitly included `graph.codeMode` (vs omitted for daemon resolution). */
  readonly codeModeExplicit: boolean;
}

/** Thin HTTP wire-schema decoder; domain snapshot invariants live in `domain/edg/edg-snapshot-record.ts` (`validateEdgSnapshot` / `applyEdgSnapshot`). */
export function parseGraphSnapshotInput(value: unknown): ParsedGraphSnapshotInput {
  const root = object(value, ["graph", "executions", "certificates"]);
  const g = objectWithOptional(root["graph"], graphFields, optionalGraphFields);
  const codeModeExplicit = "codeMode" in g;
  const codeMode = maybeBoolean(g["codeMode"]);
  const graphId = text(g["graphId"], 64);
  const graphHash = text(g["graphHash"], 64);
  const specJson = text(g["specJson"], GRAPH_BODY_MAX_BYTES);
  const graph: StoredEdgGraph = {
    graphId,
    graphHash,
    scope: { kind: choice(g["scope"], scopes) },
    rigId: maybeText(g["rigId"]),
    ownerSession: maybeText(g["ownerSession"]),
    workflowInstanceId: maybeText(g["workflowInstanceId"]),
    rootQitemId: maybeText(g["rootQitemId"]),
    specJson,
    status: decodeGraphStatus(g["status"], g["fallbackCause"]),
    codeMode,
    createdAt: timeTextOf(text(g["createdAt"], 128)),
    updatedAt: timeTextOf(text(g["updatedAt"], 128)),
  };
  const executions: StoredEdgExecution[] = recordArray(root["executions"]).map((v) => {
    const e = object(v, executionFields);
    return {
      executionId: text(e["executionId"]),
      graphId: text(e["graphId"], 64),
      nodeId: text(e["nodeId"], 64),
      attempt: integer(e["attempt"], 1),
      status: { kind: choice(e["status"], executionStatuses) },
      exitCode: e["exitCode"] === null ? null : integer(e["exitCode"], Number.MIN_SAFE_INTEGER),
      stdoutTail: maybeTailText(e["stdoutTail"]),
      stderrTail: maybeTailText(e["stderrTail"]),
      spillPath: maybeText(e["spillPath"], 4096),
      receiptHash: text(e["receiptHash"], 64),
      startedAt: timeTextOf(text(e["startedAt"], 128)),
      finishedAt: e["finishedAt"] === null ? null : timeTextOf(text(e["finishedAt"], 128)),
    };
  });
  const certificates: StoredEdgCertificate[] = recordArray(root["certificates"]).map((v) => {
    const c = object(v, certificateFields);
    const selectorKind = choice(c["selectorKind"], ["deterministic", "jev"] as const);
    const tokens = c["selectorTokens"] === "unmeasured"
      ? { kind: "unmeasured" as const }
      : { kind: "measured" as const, value: integer(c["selectorTokens"], 0) };
    return {
      certId: text(c["certId"], 64),
      graphId: text(c["graphId"], 64),
      graphHash: text(c["graphHash"], 64),
      nodeId: text(c["nodeId"], 64),
      predReceiptHashesJson: text(c["predReceiptHashesJson"], GRAPH_BODY_MAX_BYTES),
      exactArgsHash: text(c["exactArgsHash"], 64),
      receiptHash: text(c["receiptHash"], 64),
      bypassedBoundary: { kind: choice(c["bypassedBoundary"], ["in_seat_turn", "daemon_workflow_step", "seat_wakeup"] as const) },
      selectorKind: { kind: selectorKind },
      selectorTokens: tokens,
      createdAt: timeTextOf(text(c["createdAt"], 128)),
    };
  });
  return { snapshot: { graph, executions, certificates }, codeModeExplicit };
}

export function graphSnapshotOf(value: unknown): EdgGraphSnapshot {
  const { snapshot } = parseGraphSnapshotInput(value);
  if (!validateEdgSnapshot(snapshot).ok) return fail();
  return snapshot;
}
