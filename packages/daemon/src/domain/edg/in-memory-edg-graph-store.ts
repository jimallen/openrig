import { applyEdgSnapshot } from "./edg-snapshot-record.js";
import type { EdgGraphSnapshot, EdgRecordOptions, EdgRecordResult } from "./edg-snapshot.js";
import type { TimeText } from "../time-values.js";
import type { EdgGraphStore, GraphScope, GraphStatus, StoredEdgCertificate, StoredEdgExecution, StoredEdgGraph } from "./edg-graph-store.js";

/** A storage-independent fake with the same identity and parent constraints as the database. */
export class InMemoryEdgGraphStore implements EdgGraphStore {
  private readonly graphs: Map<string, StoredEdgGraph> = new Map();
  private readonly executions: Map<string, StoredEdgExecution> = new Map();
  private readonly certificates: Map<string, StoredEdgCertificate> = new Map();
  recordSnapshot(snapshot: EdgGraphSnapshot, opts?: EdgRecordOptions): EdgRecordResult {
    const draft = new InMemoryEdgGraphStore();
    for (const [k,v] of this.graphs) draft.graphs.set(k, structuredClone(v));
    for (const [k,v] of this.executions) draft.executions.set(k, structuredClone(v));
    for (const [k,v] of this.certificates) draft.certificates.set(k, structuredClone(v));
    const result = applyEdgSnapshot(draft, snapshot, opts);
    if (result.kind !== "conflict") {
      this.graphs.clear(); this.executions.clear(); this.certificates.clear();
      for (const [k,v] of draft.graphs) this.graphs.set(k,v);
      for (const [k,v] of draft.executions) this.executions.set(k,v);
      for (const [k,v] of draft.certificates) this.certificates.set(k,v);
    }
    return result;
  }
  getExecution(id: string): StoredEdgExecution | null { return structuredClone(this.executions.get(id) ?? null); }
  getCertificate(id: string): StoredEdgCertificate | null { return structuredClone(this.certificates.get(id) ?? null); }
  insertGraph(graph: StoredEdgGraph): void {
    if (this.graphs.has(graph.graphId)) throw new Error("duplicate graph");
    this.graphs.set(graph.graphId, structuredClone(graph));
  }
  insertGraphIfAbsent(graph: StoredEdgGraph): boolean {
    if (this.graphs.has(graph.graphId)) return false;
    this.graphs.set(graph.graphId, structuredClone(graph));
    return true;
  }
  updateGraphStatus(id: string, status: GraphStatus, updatedAt: TimeText): boolean {
    const graph = this.graphs.get(id);
    if (graph === undefined) return false;
    this.graphs.set(id, { ...graph, status: structuredClone(status), updatedAt });
    return true;
  }
  compareAndSwapGraphStatus(id: string, expectedStatus: GraphStatus, nextStatus: GraphStatus, updatedAt: TimeText): boolean {
    const graph = this.graphs.get(id);
    if (graph === undefined || graph.status.kind !== expectedStatus.kind) return false;
    this.graphs.set(id, { ...graph, status: structuredClone(nextStatus), updatedAt });
    return true;
  }
  insertExecution(execution: StoredEdgExecution): void {
    if (!this.graphs.has(execution.graphId) || this.executions.has(execution.executionId)) throw new Error("invalid execution");
    this.executions.set(execution.executionId, structuredClone(execution));
  }
  insertExecutionIfAbsent(execution: StoredEdgExecution): boolean {
    if (!this.graphs.has(execution.graphId)) throw new Error("invalid execution");
    if (this.executions.has(execution.executionId)) return false;
    this.executions.set(execution.executionId, structuredClone(execution));
    return true;
  }
  updateExecution(execution: StoredEdgExecution): boolean {
    const old = this.executions.get(execution.executionId);
    if (old === undefined || old.graphId !== execution.graphId || old.nodeId !== execution.nodeId || old.attempt !== execution.attempt) return false;
    this.executions.set(execution.executionId, structuredClone(execution));
    return true;
  }
  insertCertificate(certificate: StoredEdgCertificate): void {
    if (!this.graphs.has(certificate.graphId) || this.certificates.has(certificate.certId)) throw new Error("invalid certificate");
    this.certificates.set(certificate.certId, structuredClone(certificate));
  }
  getGraph(id: string): StoredEdgGraph | null { return structuredClone(this.graphs.get(id) ?? null); }
  listGraphs(): StoredEdgGraph[] { return structuredClone([...this.graphs.values()]); }
  listActiveGraphsByScope(scope: GraphScope): StoredEdgGraph[] {
    return structuredClone([...this.graphs.values()].filter((g) => g.scope.kind === scope.kind && g.status.kind === "active"));
  }
  listExecutions(id: string): StoredEdgExecution[] { return structuredClone([...this.executions.values()].filter(x => x.graphId === id)); }
  listCertificates(id: string): StoredEdgCertificate[] { return structuredClone([...this.certificates.values()].filter(x => x.graphId === id)); }
}
