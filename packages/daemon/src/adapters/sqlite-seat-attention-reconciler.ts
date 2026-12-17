import { systemClock } from "./system-clock.js";
import type { Clock } from "../domain/time-values.js";
import type Database from "better-sqlite3";
import {
  SeatAttentionReconciler,
  rebindAndVerifyPaneIdentity,
  type PaneIdentityReconcileResult,
  type SeatRotationStore,
} from "../domain/seat-attention-reconciler.js";
import type { NodeId } from "../domain/node-id.js";
import type { ClaudeResumeRotation } from "../domain/native-process-lineage.js";
import { CLAUDE_RESUME_ROTATION_COLUMNS, claudeResumeRotation } from "../domain/session-registry.js";
import { bindSqliteConnection, sqliteConnectionOf } from "./sqlite-connection-identity.js";

export class SqliteSeatRotationStore implements SeatRotationStore {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  storedRotation(nodeId: NodeId, expectedToken: string): ClaudeResumeRotation | null {
    try {
      const row = this.db.prepare(
        `SELECT ${CLAUDE_RESUME_ROTATION_COLUMNS} FROM sessions WHERE node_id = ? ORDER BY id DESC LIMIT 1`,
      ).get(nodeId) as Parameters<typeof claudeResumeRotation>[0];
      return row?.resume_token === expectedToken ? claudeResumeRotation(row) : null;
    } catch {
      return null;
    }
  }
}

/** Adapter-edge SQLite connection guard for rebindAndVerifyPaneIdentity (moved verbatim from domain/seat-attention-reconciler.ts). */
export async function rebindAndVerifyPaneIdentityOverSqlite(
  input: Omit<Parameters<typeof rebindAndVerifyPaneIdentity>[0], "clock"> & { clock?: Clock },
): Promise<PaneIdentityReconcileResult> {
  if (input.personaLaunch && !sqliteConnectionOf(input.rotationStore).isConnectionSharedBy(sqliteConnectionOf(input.personaLaunch.writer))) {
    throw new Error("PaneIdentity: personaLaunchWriter must share the same db handle");
  }
  return rebindAndVerifyPaneIdentity({ ...input, clock: input.clock ?? systemClock });
}

/** Adapter-edge SQLite connection guard for SeatAttentionReconciler (moved verbatim from domain/seat-attention-reconciler.ts). */
export function composeSeatAttentionReconciler(
  deps: ConstructorParameters<typeof SeatAttentionReconciler>[0],
): SeatAttentionReconciler {
  if (deps.rotationStore && !sqliteConnectionOf(deps.rotationStore).isConnectionSharedBy(sqliteConnectionOf(deps.seatReader))) {
    throw new Error("SeatAttentionReconciler: seat reader must share the same database connection");
  }
  return new SeatAttentionReconciler({ ...deps, listProcesses: deps.listProcesses });
}
