import type { TimeText } from "../time-values.js";

/** Durable EDG graph records and receipts. This port owns no storage technology. */
export interface GraphScope { readonly kind: "in_seat" | "workflow" | "queue_continuation" }
export interface GraphStatus { readonly kind: "active" | "completed" | "aborted_fallback" | "failed" }
export interface ExecutionStatus { readonly kind: "running" | "ok" | "failed" | "skipped" | "timeout" }

export interface StoredEdgGraph {
  graphId: string; graphHash: string; scope: GraphScope; rigId: string | null; ownerSession: string | null;
  workflowInstanceId: string | null; rootQitemId: string | null; specJson: string; status: GraphStatus;
  createdAt: TimeText; updatedAt: TimeText;
}
export interface StoredEdgExecution {
  executionId: string; graphId: string; nodeId: string; attempt: number; status: ExecutionStatus; exitCode: number | null;
  stdoutTail: string | null; stderrTail: string | null; spillPath: string | null; receiptHash: string;
  startedAt: TimeText; finishedAt: TimeText | null;
}
export interface StoredEdgCertificate {
  certId: string; graphId: string; graphHash: string; nodeId: string; predReceiptHashesJson: string;
  exactArgsHash: string; receiptHash: string; bypassedBoundary: string; selectorKind: string; selectorTokens: number; createdAt: TimeText;
}
export interface EdgGraphStore {
  insertGraph(graph: StoredEdgGraph): void;
  updateGraphStatus(graphId: string, status: GraphStatus, updatedAt: TimeText): boolean;
  insertExecution(execution: StoredEdgExecution): void;
  insertCertificate(certificate: StoredEdgCertificate): void;
  updateExecution(execution: StoredEdgExecution): boolean;
  getGraph(graphId: string): StoredEdgGraph | null;
  listGraphs(): StoredEdgGraph[];
  listExecutions(graphId: string): StoredEdgExecution[];
  listCertificates(graphId: string): StoredEdgCertificate[];
}
