import { timeTextOf, type TimeText } from "../time-values.js";
import type { SubstitutionCertificate } from "./edg-certificate.js";
import type { EdgGraphSnapshot, EdgRecordOptions, EdgRecordResult } from "./edg-snapshot.js";
import type { FallbackCause } from "./edg-fallback-cause.js";

/** Durable EDG graph records and receipts. This port owns no storage technology. */
export interface GraphScope { readonly kind: "in_seat" | "workflow" | "queue_continuation" }
export interface GraphStatus {
  readonly kind: "active" | "completed" | "aborted_fallback" | "failed";
  /** workspaces-q082e: why the graph fell back; meaningful only for "aborted_fallback" (absent there = "unknown"), ignored otherwise. */
  readonly cause?: FallbackCause | undefined;
}

/** The fallback cause a status records: null unless the graph fell back; a fallback without a recorded cause is "unknown". */
export function fallbackCauseOfStatus(status: GraphStatus): FallbackCause | null {
  return status.kind === "aborted_fallback" ? status.cause ?? "unknown" : null;
}
export interface BypassedBoundary { readonly kind: "in_seat_turn" | "daemon_workflow_step" | "seat_wakeup" }
export interface SelectorKind { readonly kind: "deterministic" | "jev" }
export interface ExecutionStatus { readonly kind: "running" | "ok" | "failed" | "skipped" | "timeout" }

export interface StoredEdgGraph {
  graphId: string; graphHash: string; scope: GraphScope; rigId: string | null; ownerSession: string | null;
  workflowInstanceId: string | null; rootQitemId: string | null; specJson: string; status: GraphStatus;
  /** Factual `sessions.code_mode` at record time: `true` = Code Mode, `false` = standard, `null` = unrecorded. */
  codeMode?: boolean | null;
  createdAt: TimeText; updatedAt: TimeText;
}
export interface StoredEdgExecution {
  executionId: string; graphId: string; nodeId: string; attempt: number; status: ExecutionStatus; exitCode: number | null;
  stdoutTail: string | null; stderrTail: string | null; spillPath: string | null; receiptHash: string;
  startedAt: TimeText; finishedAt: TimeText | null;
}
export type SelectorTokens = { readonly kind: "measured"; readonly value: number } | { readonly kind: "unmeasured" };

/** Translate the Phase 1 certificate without inventing a count for Jev. */
export function storedEdgCertificateOf(c: SubstitutionCertificate): StoredEdgCertificate {
  return { certId: c.certId, graphId: c.graphId, graphHash: c.graphHash, nodeId: c.stepId,
    predReceiptHashesJson: JSON.stringify(c.predReceiptHashes), exactArgsHash: c.exactArgsHash, receiptHash: c.receiptHash,
    bypassedBoundary: { kind: c.bypassedBoundary }, selectorKind: { kind: c.selectorKind },
    selectorTokens: c.selectorTokens === "unmeasured" ? { kind: "unmeasured" } : { kind: "measured", value: c.selectorTokens }, createdAt: timeTextOf(c.createdAt) };
}

export interface StoredEdgCertificate {
  certId: string; graphId: string; graphHash: string; nodeId: string; predReceiptHashesJson: string;
  exactArgsHash: string; receiptHash: string; bypassedBoundary: BypassedBoundary; selectorKind: SelectorKind; selectorTokens: SelectorTokens; createdAt: TimeText;
}
export interface EdgGraphStore {
  recordSnapshot(snapshot: EdgGraphSnapshot, opts?: EdgRecordOptions): EdgRecordResult;
  getExecution(executionId: string): StoredEdgExecution | null;
  getCertificate(certId: string): StoredEdgCertificate | null;
  insertGraph(graph: StoredEdgGraph): void;
  /** Atomically insert graph iff `graph_id` does not yet exist (returns true if inserted, false if already present). */
  insertGraphIfAbsent(graph: StoredEdgGraph): boolean;
  updateGraphStatus(graphId: string, status: GraphStatus, updatedAt: TimeText): boolean;
  /** Atomic CAS graph status transition (workspaces-q0ygw.3.3): returns true iff current status matched expectedStatus. */
  compareAndSwapGraphStatus(graphId: string, expectedStatus: GraphStatus, nextStatus: GraphStatus, updatedAt: TimeText): boolean;
  insertExecution(execution: StoredEdgExecution): void;
  /** Atomic single-fire execution claim (workspaces-q0ygw.3.3): returns true iff executionId was absent and inserted. */
  insertExecutionIfAbsent(execution: StoredEdgExecution): boolean;
  insertCertificate(certificate: StoredEdgCertificate): void;
  updateExecution(execution: StoredEdgExecution): boolean;
  getGraph(graphId: string): StoredEdgGraph | null;
  listGraphs(): StoredEdgGraph[];
  /** List active graphs for a scope (workspaces-q0ygw.3.3). */
  listActiveGraphsByScope(scope: GraphScope): StoredEdgGraph[];
  listExecutions(graphId: string): StoredEdgExecution[];
  listCertificates(graphId: string): StoredEdgCertificate[];
}
