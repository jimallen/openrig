import type { StoredEdgCertificate, StoredEdgExecution, StoredEdgGraph } from "./edg-graph-store.js";
import type { FallbackCause } from "./edg-fallback-cause.js";

/** An atomic snapshot of a locally authoritative EDG run. */
export interface EdgGraphSnapshot {
  graph: StoredEdgGraph;
  executions: StoredEdgExecution[];
  certificates: StoredEdgCertificate[];
}
export type EdgRecordResult =
  | { kind: "recorded" | "replay" | "stale" }
  | { kind: "conflict"; reason: string }
  | { kind: "invalid"; reason: string };

/**
 * Atomic snapshot-recording options (workspaces-q0ygw.8 F2).
 * When `codeModeExplicit === false` (wire omitted `graph.codeMode`, e.g. `rig graph run` / `resume`),
 * `applyEdgSnapshot` preserves `oldGraph.codeMode` if the graph already exists and calls
 * `resolveSessionCodeMode(ownerSession)` ONLY when inserting a brand-new graph — inside the store's transaction.
 */
export interface EdgRecordOptions {
  readonly codeModeExplicit?: boolean;
  readonly resolveSessionCodeMode?: (ownerSession: string) => boolean | null;
  /** workspaces-q082e: the rig an owner session names, for a new graph recorded without one; null when the session names none. */
  readonly resolveSessionRig?: (ownerSession: string) => string | null;
}

/** Values on the HTTP wire; times are the text already stored by Layer 1. */
export interface EdgGraphSnapshotWire {
  graph: Omit<StoredEdgGraph, "scope" | "status" | "createdAt" | "updatedAt"> & {
    scope: StoredEdgGraph["scope"]["kind"]; status: StoredEdgGraph["status"]["kind"]; createdAt: string; updatedAt: string;
    /** workspaces-q082e: why an "aborted_fallback" graph fell back; null or absent otherwise (absent from an older reporter: "unknown"). */
    fallbackCause?: FallbackCause | null;
  };
  executions: (Omit<StoredEdgExecution, "status" | "startedAt" | "finishedAt"> & {
    status: StoredEdgExecution["status"]["kind"]; startedAt: string; finishedAt: string | null;
  })[];
  certificates: (Omit<StoredEdgCertificate, "selectorTokens" | "createdAt" | "bypassedBoundary" | "selectorKind"> & {
    bypassedBoundary: StoredEdgCertificate["bypassedBoundary"]["kind"]; selectorKind: StoredEdgCertificate["selectorKind"]["kind"];
    selectorTokens: number | "unmeasured"; createdAt: string;
  })[];
}

/** Present exactly the shared wire contract, so an inspected snapshot can be replayed. */
export function edgSnapshotWireOf(snapshot: EdgGraphSnapshot): EdgGraphSnapshotWire {
  const { graph, executions, certificates } = snapshot;
  return {
    graph: { ...graph, codeMode: graph.codeMode ?? null, scope: graph.scope.kind, status: graph.status.kind,
      // workspaces-q082e: only a recorded cause travels, so a snapshot read back and replayed is the snapshot that was recorded.
      ...(graph.status.kind === "aborted_fallback" && graph.status.cause !== undefined ? { fallbackCause: graph.status.cause } : {}) },
    executions: executions.map(e => ({ ...e, status: e.status.kind })),
    certificates: certificates.map(c => ({ ...c, bypassedBoundary: c.bypassedBoundary.kind, selectorKind: c.selectorKind.kind,
      selectorTokens: c.selectorTokens.kind === "unmeasured" ? "unmeasured" : c.selectorTokens.value })),
  };
}
