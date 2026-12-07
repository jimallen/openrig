import type Database from "better-sqlite3";
import { logicalId as mintLogicalId } from "../domain/logical-id.js";
import { nodeId as mintNodeId } from "../domain/node-id.js";
import { rigId as mintRigId } from "../domain/rig-id.js";
import type {
  ReconcileSeatCommitCollaborators,
  ReconcileSeatCommitInput,
  ReconcileSeatCommitResult,
  SessionReconcilerNode,
  SessionReconcilerStorage,
} from "../domain/session-reconciler.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";

interface SqliteSessionReconcilerNodeRow {
  readonly id: string;
  readonly rig_id: string;
  readonly logical_id: string;
  readonly runtime: string | null;
  readonly cwd: string | null;
}

export class SqliteSessionReconcilerStorage implements SessionReconcilerStorage {
  constructor(private readonly db: Database.Database) {}

  getNodeSummary(nodeId: string): SessionReconcilerNode | undefined {
    const row = this.db
      .prepare<[string], SqliteSessionReconcilerNodeRow>("SELECT id, rig_id, logical_id, runtime, cwd FROM nodes WHERE id = ?")
      .get(nodeId);
    if (!row) return undefined;
    return {
      id: mintNodeId(row.id),
      rigId: mintRigId(row.rig_id),
      logicalId: mintLogicalId(row.logical_id),
      runtime: row.runtime,
      cwd: row.cwd,
    };
  }

  commitReconciledSeat(
    commit: ReconcileSeatCommitInput,
    collaborators: ReconcileSeatCommitCollaborators,
  ): ReconcileSeatCommitResult {
    return this.db.transaction(() => {
      // The live process being re-adopted is the one the seat's newest row of this name launched: it is still on that row's
      // Claude home, so the new row carries it (readers of its files key on the launched home).
      const launchedHome = collaborators.sessionRecords.launchedClaudeHomeOf(commit.nodeId, commit.sessionName);
      // ...and in that row's Code Mode (workspaces-o9o.123: the conversation's mode, not the seat's current declaration).
      const launchedCodeMode = collaborators.sessionRecords.launchedCodeModeOf(commit.nodeId, commit.sessionName);
      const reconciled = collaborators.seatWriter.reconcileClaimedSeat(commit.seatKey, {
        sessionName: commit.sessionName,
        binding: commit.binding,
        launchedClaudeHome: launchedHome,
        launchedCodeMode,
      });
      if (reconciled.kind !== "reconciled") {
        throw new Error(reconciled.kind === "refused" ? reconciled.reason : `Seat ${commit.logicalId} no longer exists`);
      }
      const sessionId = reconciled.sessionId;
      if (commit.buildIdentityVerdict) {
        collaborators.seatWriter.recordIdentityVerdict(commit.seatKey, commit.buildIdentityVerdict(sessionId));
      }
      const persistedEvent = appendEventInTransaction(this.db, {
        type: "node.reconciled",
        rigId: commit.rigId,
        nodeId: commit.nodeId,
        logicalId: commit.logicalId,
        sessionName: commit.sessionName,
      });
      return { sessionId, persistedEvent };
    })();
  }

  sharesConnectionWith(handle: unknown): boolean {
    return handle === this.db;
  }

  isConnectionSharedBy(collaborator: { sharesConnectionWith(handle: unknown): boolean }): boolean {
    return collaborator.sharesConnectionWith(this.db);
  }
}
