import { canonicalJson } from "./edg-hash.js";
import { isFallbackCause } from "./edg-fallback-cause.js";
import { fallbackCauseOfStatus, type EdgGraphStore, type StoredEdgCertificate, type StoredEdgExecution } from "./edg-graph-store.js";
import type { EdgGraphSnapshot, EdgRecordOptions, EdgRecordResult } from "./edg-snapshot.js";
import { EdgWallPolicy, GRAPH_ID_PATTERN, STEP_ID_PATTERN } from "./edg-types.js";
import { validateGraph } from "./edg-validator.js";

export const GRAPH_SNAPSHOT_MAX_RECORDS: number = 1024;
export const GRAPH_SPEC_MAX_BYTES: number = 2 * 1024 * 1024;

const HEX64_PATTERN = /^[0-9a-f]{64}$/;
const utf8Encoder = new TextEncoder();
const utf8Bytes = (value: string): number => utf8Encoder.encode(value).length;

const equal = (a: unknown, b: unknown): boolean => canonicalJson(a) === canonicalJson(b);
const conflict = (reason: string): EdgRecordResult => ({ kind: "conflict", reason });
const invalid = (reason: string): EdgRecordResult => ({ kind: "invalid", reason });

export type EdgSnapshotValidation = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * workspaces-43k2.91 (U14, F234): Domain invariants for an EDG graph snapshot.
 * Enforced on every persistence boundary (HTTP route, workflow guarded_exec, SQLite & in-memory stores):
 *   - record-count caps (`GRAPH_SNAPSHOT_MAX_RECORDS`),
 *   - `GRAPH_ID_PATTERN` & 64-hex hash validity,
 *   - `fallbackCause` restricted to `aborted_fallback` and the closed `FallbackCause` set,
 *   - `validateGraph` spec validity plus `graphId` and `graphHash` equality with the validated spec; the spec is checked under the
 *     absolute wall ceiling (workspaces-egtav): a snapshot records what a host already admitted and ran, it is not a new admission,
 *   - execution & certificate step `nodeId` membership in the validated spec and `maxOutputBytes` UTF-8 tail bounds,
 *   - 64-hex hash fields & `predReceiptHashesJson` 64-hex array integrity.
 */
export function validateEdgSnapshot(snapshot: EdgGraphSnapshot): EdgSnapshotValidation {
  const { graph, executions, certificates } = snapshot;
  if (executions.length > GRAPH_SNAPSHOT_MAX_RECORDS) return { ok: false, reason: "executions_limit" };
  if (certificates.length > GRAPH_SNAPSHOT_MAX_RECORDS) return { ok: false, reason: "certificates_limit" };
  if (graph.graphId.length === 0 || utf8Bytes(graph.graphId) > 64 || !GRAPH_ID_PATTERN.test(graph.graphId)) {
    return { ok: false, reason: "graph_id" };
  }
  if (!HEX64_PATTERN.test(graph.graphHash)) return { ok: false, reason: "graph_hash" };
  if (graph.status.cause !== undefined) {
    if (graph.status.kind !== "aborted_fallback" || !isFallbackCause(graph.status.cause)) {
      return { ok: false, reason: "fallback_cause" };
    }
  }
  if (graph.specJson.length === 0 || utf8Bytes(graph.specJson) > GRAPH_SPEC_MAX_BYTES) {
    return { ok: false, reason: "spec_too_large" };
  }
  let parsedSpec: unknown;
  try {
    parsedSpec = JSON.parse(graph.specJson);
  } catch {
    return { ok: false, reason: "spec_json" };
  }
  const checked = validateGraph(parsedSpec, EdgWallPolicy.absolute);
  if (!checked.ok) return { ok: false, reason: "spec_invalid" };
  if (checked.spec.graphId !== undefined && checked.spec.graphId !== graph.graphId) {
    return { ok: false, reason: "spec_graph_id_mismatch" };
  }
  if (checked.spec.graphHash !== graph.graphHash) {
    return { ok: false, reason: "spec_graph_hash_mismatch" };
  }

  const nodeIds = new Set(checked.spec.steps.map((step) => step.id.toString()));
  const maxOutputBytes = checked.spec.limits.maxOutputBytes;

  for (const execution of executions) {
    if (execution.graphId !== graph.graphId) return { ok: false, reason: "execution_graph_id" };
    if (!STEP_ID_PATTERN.test(execution.nodeId) || !nodeIds.has(execution.nodeId)) {
      return { ok: false, reason: "execution_node_id" };
    }
    if (!Number.isSafeInteger(execution.attempt) || execution.attempt < 1) {
      return { ok: false, reason: "execution_attempt" };
    }
    if (execution.exitCode !== null && !Number.isSafeInteger(execution.exitCode)) {
      return { ok: false, reason: "execution_exit_code" };
    }
    if (execution.stdoutTail !== null && utf8Bytes(execution.stdoutTail) > maxOutputBytes) {
      return { ok: false, reason: "execution_stdout_tail" };
    }
    if (execution.stderrTail !== null && utf8Bytes(execution.stderrTail) > maxOutputBytes) {
      return { ok: false, reason: "execution_stderr_tail" };
    }
    if (!HEX64_PATTERN.test(execution.receiptHash)) {
      return { ok: false, reason: "execution_receipt_hash" };
    }
  }

  for (const certificate of certificates) {
    if (certificate.graphId !== graph.graphId || certificate.graphHash !== graph.graphHash) {
      return { ok: false, reason: "certificate_graph_mismatch" };
    }
    if (!STEP_ID_PATTERN.test(certificate.nodeId) || !nodeIds.has(certificate.nodeId)) {
      return { ok: false, reason: "certificate_node_id" };
    }
    if (!HEX64_PATTERN.test(certificate.certId) || !HEX64_PATTERN.test(certificate.exactArgsHash) || !HEX64_PATTERN.test(certificate.receiptHash)) {
      return { ok: false, reason: "certificate_hash" };
    }
    if (certificate.selectorTokens.kind === "measured" && (!Number.isSafeInteger(certificate.selectorTokens.value) || certificate.selectorTokens.value < 0)) {
      return { ok: false, reason: "certificate_selector_tokens" };
    }
    if (certificate.predReceiptHashesJson.length === 0 || utf8Bytes(certificate.predReceiptHashesJson) > GRAPH_SPEC_MAX_BYTES) {
      return { ok: false, reason: "certificate_pred_hashes" };
    }
    let predHashes: unknown;
    try {
      predHashes = JSON.parse(certificate.predReceiptHashesJson);
    } catch {
      return { ok: false, reason: "certificate_pred_hashes" };
    }
    if (!Array.isArray(predHashes) || predHashes.some((x) => typeof x !== "string" || !HEX64_PATTERN.test(x))) {
      return { ok: false, reason: "certificate_pred_hashes" };
    }
  }

  return { ok: true };
}

/** Validate the entire snapshot before the first write. Caller supplies an atomic transaction. */
export function applyEdgSnapshot(store: EdgGraphStore, snapshot: EdgGraphSnapshot, opts?: EdgRecordOptions): EdgRecordResult {
  const verdict = validateEdgSnapshot(snapshot);
  if (!verdict.ok) return invalid(verdict.reason);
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
  // workspaces-q082e: the in-seat reporter cannot name its rig, so a new graph recorded without one takes the rig its owner session names
  // (opts.resolveSessionRig: member@rig, the rule the continuation already uses; none for an external or human session). An existing record keeps
  // the rig it has, so a graph recorded before this rule keeps null instead of conflicting on a resume.
  const effectiveRigId = graph.rigId ?? (oldGraph ? oldGraph.rigId : graph.ownerSession === null || !opts?.resolveSessionRig ? null : opts.resolveSessionRig(graph.ownerSession));
  const effectiveGraph = effectiveCodeMode === (graph.codeMode ?? null) && effectiveRigId === graph.rigId
    ? graph
    : { ...graph, codeMode: effectiveCodeMode, rigId: effectiveRigId };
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
  // workspaces-q082e: a graph that halts again for another cause changes status too, so its recorded cause is the latest one.
  if (oldGraph && (oldGraph.status.kind !== graph.status.kind || fallbackCauseOfStatus(oldGraph.status) !== fallbackCauseOfStatus(graph.status))) {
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
