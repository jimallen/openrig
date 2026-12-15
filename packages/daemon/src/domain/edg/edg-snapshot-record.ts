import { canonicalJson } from "./edg-hash.js";
import type { EdgGraphStore, StoredEdgCertificate, StoredEdgExecution } from "./edg-graph-store.js";
import type { EdgGraphSnapshot, EdgRecordOptions, EdgRecordResult } from "./edg-snapshot.js";

const equal = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);
const conflict = (reason: string): EdgRecordResult => ({ kind: "conflict", reason });

/** Validate the entire snapshot before the first write. Caller supplies an atomic transaction. */
export function applyEdgSnapshot(store: EdgGraphStore, snapshot: EdgGraphSnapshot, opts?: EdgRecordOptions): EdgRecordResult {
  const { graph, executions, certificates } = snapshot;
  const oldGraph = store.getGraph(graph.graphId);
  let effectiveCodeMode: boolean | null = graph.codeMode ?? null;
  if (opts?.codeModeExplicit === false) {
    if (oldGraph) {
      effectiveCodeMode = oldGraph.codeMode ?? null;
    } else if (graph.ownerSession !== null && opts.resolveSessionCodeMode) {
      effectiveCodeMode = opts.resolveSessionCodeMode(graph.ownerSession);
    }
  }
  const effectiveGraph = effectiveCodeMode === (graph.codeMode ?? null)
    ? graph
    : { ...graph, codeMode: effectiveCodeMode };
  if (oldGraph && (oldGraph.graphHash !== effectiveGraph.graphHash || oldGraph.specJson !== effectiveGraph.specJson || oldGraph.scope.kind !== effectiveGraph.scope.kind
    || oldGraph.rigId !== effectiveGraph.rigId || oldGraph.ownerSession !== effectiveGraph.ownerSession
    || oldGraph.workflowInstanceId !== effectiveGraph.workflowInstanceId || oldGraph.rootQitemId !== effectiveGraph.rootQitemId
    || (oldGraph.codeMode ?? null) !== (effectiveGraph.codeMode ?? null)
    || oldGraph.createdAt !== effectiveGraph.createdAt)) return conflict("graph_identity");
  const seenExecutions: Set<string> = new Set();
  const seenCertificates: Set<string> = new Set();
  const inserts: StoredEdgExecution[] = [];
  const updates: StoredEdgExecution[] = [];
  const certInserts: StoredEdgCertificate[] = [];
  let stale = false;
  for (const execution of executions) {
    if (execution.graphId !== graph.graphId || seenExecutions.has(execution.executionId)) return conflict("execution_identity");
    seenExecutions.add(execution.executionId);
    const old = store.getExecution(execution.executionId);
    if (!old) { inserts.push(execution); continue; }
    if (old.graphId !== execution.graphId || old.nodeId !== execution.nodeId || old.attempt !== execution.attempt) return conflict("execution_identity");
    if (equal(old, execution)) continue;
    if (old.status.kind !== "running" && execution.status.kind === "running") { stale = true; continue; }
    if (old.status.kind !== "running" || execution.status.kind === "running") return conflict("execution_status");
    updates.push(execution);
  }
  for (const certificate of certificates) {
    if (certificate.graphId !== graph.graphId || certificate.graphHash !== graph.graphHash || seenCertificates.has(certificate.certId)) return conflict("certificate_identity");
    seenCertificates.add(certificate.certId);
    const old = store.getCertificate(certificate.certId);
    if (old && !equal(old, certificate)) return conflict("certificate_identity");
    if (!old) certInserts.push(certificate);
  }
  if (inserts.length > 0) {
    const previous = oldGraph ? store.listExecutions(graph.graphId) : [];
    const attemptsByNode: Map<string, Set<number>> = new Map();
    for (const execution of previous) {
      const attempts = attemptsByNode.get(execution.nodeId) ?? new Set<number>();
      attempts.add(execution.attempt);
      attemptsByNode.set(execution.nodeId, attempts);
    }
    for (const execution of inserts) {
      const attempts = attemptsByNode.get(execution.nodeId) ?? new Set<number>();
      if (attempts.has(execution.attempt)) return conflict("execution_attempt");
      attempts.add(execution.attempt);
      attemptsByNode.set(execution.nodeId, attempts);
    }
    if (oldGraph && oldGraph.status.kind !== "active") {
      const maxAttempt = previous.reduce((max, execution) => Math.max(max, execution.attempt), 0);
      if (!inserts.every(e => e.attempt > maxAttempt)) return conflict("resume_attempt");
    }
  }
  let changeStatus = false;
  if (oldGraph && oldGraph.status.kind !== graph.status.kind) {
    if (oldGraph.status.kind === "active") changeStatus = graph.status.kind !== "active";
    else if (inserts.length === 0) stale = true;
    else changeStatus = true;
  }
  if (stale) return { kind: "stale" };
  if (!oldGraph) store.insertGraph(effectiveGraph);
  for (const execution of inserts) store.insertExecution(execution);
  for (const execution of updates) {
    if (!store.updateExecution(execution)) throw new Error("EDG execution changed during atomic snapshot");
  }
  for (const certificate of certInserts) store.insertCertificate(certificate);
  if (changeStatus && !store.updateGraphStatus(graph.graphId, graph.status, graph.updatedAt)) throw new Error("EDG graph changed during atomic snapshot");
  return { kind: !oldGraph || inserts.length > 0 || updates.length > 0 || certInserts.length > 0 || changeStatus ? "recorded" : "replay" };
}
