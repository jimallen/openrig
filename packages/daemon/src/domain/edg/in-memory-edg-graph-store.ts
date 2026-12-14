import type { TimeText } from "../time-values.js";
import type { EdgGraphStore, GraphStatus, StoredEdgCertificate, StoredEdgExecution, StoredEdgGraph } from "./edg-graph-store.js";

/** A storage-independent fake with the same identity and parent constraints as the database. */
export class InMemoryEdgGraphStore implements EdgGraphStore {
  private readonly graphs: Map<string, StoredEdgGraph> = new Map();
  private readonly executions: Map<string, StoredEdgExecution> = new Map();
  private readonly certificates: Map<string, StoredEdgCertificate> = new Map();
  insertGraph(graph: StoredEdgGraph): void {
    if (this.graphs.has(graph.graphId)) throw new Error("duplicate graph");
    this.graphs.set(graph.graphId, structuredClone(graph));
  }
  updateGraphStatus(id: string, status: GraphStatus, updatedAt: TimeText): boolean {
    const graph = this.graphs.get(id);
    if (graph === undefined) return false;
    this.graphs.set(id, { ...graph, status: structuredClone(status), updatedAt });
    return true;
  }
  insertExecution(execution: StoredEdgExecution): void {
    if (!this.graphs.has(execution.graphId) || this.executions.has(execution.executionId)) throw new Error("invalid execution");
    this.executions.set(execution.executionId, structuredClone(execution));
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
  listExecutions(id: string): StoredEdgExecution[] { return structuredClone([...this.executions.values()].filter(x => x.graphId === id)); }
  listCertificates(id: string): StoredEdgCertificate[] { return structuredClone([...this.certificates.values()].filter(x => x.graphId === id)); }
}
