import fs from "node:fs";
import type Database from "better-sqlite3";
import type { RigId } from "../domain/rig-id.js";
import type { NodeId } from "../domain/node-id.js";
import type { SessionName } from "../domain/session-name.js";
import type {
  AlreadyStoppedSeatCommit,
  RigTeardownFiles,
  RigTeardownStorage,
  StoppedSeatCommit,
} from "../domain/rig-teardown.js";
import type { SessionRecords } from "../domain/session-records.js";
import { SessionRegistry } from "../domain/session-registry.js";
import type { SeatWriteOutcome } from "../domain/seat/seat-writer.js";
import { SqliteSeatWriter } from "./sqlite-seat-writer.js";
import { seatOfNode, seatOfSession } from "./sqlite-seat-reader.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

export class SqliteRigTeardownStorage implements RigTeardownStorage {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  isRigArchived(rigId: RigId): boolean {
    const row = this.db.prepare<[RigId], { archived_at: string | null }>("SELECT archived_at FROM rigs WHERE id = ?").get(rigId);
    return (row?.archived_at ?? null) !== null;
  }

  commitStoppedSeat(input: StoppedSeatCommit, sessions: SessionRecords): SeatWriteOutcome {
    return this.db.transaction((): SeatWriteOutcome => {
      const stopOutcome = this.onSeatOfRow(input.sessionId, sessions, (writer, seat) => writer.stopSessionRow(seat, input.sessionId));
      if (stopOutcome.kind === "refused") return stopOutcome;
      const clearOutcome = this.clearNodeBinding(input.nodeId, sessions);
      if (clearOutcome.kind === "refused") return clearOutcome;
      return stopOutcome;
    })();
  }

  commitAlreadyStoppedSeatIfUnchanged(input: AlreadyStoppedSeatCommit, sessions: SessionRecords): boolean {
    return this.db.transaction(() => {
      // A launch may have rebound the node while the absence probe awaited.
      if (
        this.unstoppedLatestEndedSessionsOfRig(input.rigId).some((current) => current.id === input.sessionId)
        && JSON.stringify(sessions.bindingOf(input.nodeId)) === JSON.stringify(input.expectedBinding)
      ) {
        const stopOutcome = this.onSeatOfRow(input.sessionId, sessions, (writer, seat) => writer.stopSessionRow(seat, input.sessionId));
        if (stopOutcome.kind === "refused") return false;
        const clearOutcome = this.clearNodeBinding(input.nodeId, sessions);
        return clearOutcome.kind !== "refused";
      }
      return false;
    })();
  }

  detachAdoptedSession(sessionId: string, sessions: SessionRecords): SeatWriteOutcome {
    return this.onSeatOfRow(sessionId, sessions, (writer, seat) => writer.detachSessionRow(seat, sessionId));
  }

  stopSessionRow(sessionId: string, sessions: SessionRecords): SeatWriteOutcome {
    return this.onSeatOfRow(sessionId, sessions, (writer, seat) => writer.stopSessionRow(seat, sessionId));
  }

  restoreDuplicateAfterFailedKill(sessionId: string, status: string, sessions: SessionRecords): SeatWriteOutcome {
    return this.onSeatOfRow(sessionId, sessions, (writer, seat) => writer.restoreDuplicateAfterFailedKill(seat, sessionId, status));
  }

  /** workspaces-3lrr + workspaces-kf3p5 (R142 F1): route every row write through SeatWriter over the orchestrator's
   *  own records and surface the full SeatWriteOutcome so refused compensations or stops are never silently discarded. */
  private onSeatOfRow(sessionId: string, sessions: SessionRecords, write: (writer: SqliteSeatWriter, seat: NonNullable<ReturnType<typeof seatOfSession>>) => SeatWriteOutcome): SeatWriteOutcome {
    const seat = seatOfSession(this.db, sessionId);
    if (seat === null) return { kind: "no-seat" };
    return write(new SqliteSeatWriter(this.db, new SessionRegistry(sessions)), seat);
  }

  /** workspaces-43k2.25 (F134): binding clears go through SeatWriter.clearBinding, never raw SQL bypass. */
  private clearNodeBinding(nodeId: NodeId, sessions: SessionRecords): SeatWriteOutcome {
    const seat = seatOfNode(this.db, nodeId);
    if (seat === null) return { kind: "no-seat" };
    return new SqliteSeatWriter(this.db, new SessionRegistry(sessions)).clearBinding(seat);
  }

  unstoppedLatestEndedSessionsOfRig(rigId: RigId): { id: string; nodeId: NodeId; sessionName: SessionName }[] {
    const rows = this.db.prepare<[RigId], { id: string; node_id: NodeId; session_name: SessionName }>(`
      SELECT s.id, s.node_id, s.session_name FROM sessions s JOIN nodes n ON n.id = s.node_id
      WHERE n.rig_id = ? AND s.status IN ('exited', 'detached')
        AND s.intentionally_stopped = 0
        AND s.id = (SELECT latest.id FROM sessions latest WHERE latest.node_id = n.id
          ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1)
    `).all(rigId);
    return rows.map((row) => ({ id: row.id, nodeId: row.node_id, sessionName: row.session_name }));
  }

  otherActiveRigNodeCwds(rigId: RigId): { rigId: RigId; runtime: string | null; cwd: string; sessionName: SessionName | null }[] {
    const rows = this.db.prepare<[RigId], { rig_id: RigId; runtime: string | null; cwd: string; session_name: SessionName | null }>(`
      SELECT n.rig_id, n.runtime, n.cwd,
        (SELECT s.session_name FROM sessions s WHERE s.node_id = n.id ORDER BY s.created_at DESC, s.id DESC LIMIT 1) AS session_name
      FROM nodes n
      JOIN rigs r ON r.id = n.rig_id
      WHERE r.archived_at IS NULL AND r.id <> ? AND n.cwd IS NOT NULL
    `).all(rigId);
    return rows.map((row) => ({ rigId: row.rig_id, runtime: row.runtime, cwd: row.cwd, sessionName: row.session_name }));
  }

  distinctNodeCwdsOfRig(rigId: RigId): { runtime: string | null; cwd: string | null; sessionName: SessionName | null }[] {
    const rows = this.db.prepare<[RigId], { runtime: string | null; cwd: string | null; session_name: SessionName | null }>(`
      SELECT n.runtime, n.cwd,
        (SELECT s.session_name FROM sessions s WHERE s.node_id = n.id ORDER BY s.created_at DESC, s.id DESC LIMIT 1) AS session_name
      FROM nodes n
      WHERE n.rig_id = ?
    `).all(rigId);
    return rows.map((row) => ({ runtime: row.runtime, cwd: row.cwd, sessionName: row.session_name }));
  }
}

export const nodeRigTeardownFiles: RigTeardownFiles = {
  exists: (path) => fs.existsSync(path),
  readFile: (path) => fs.readFileSync(path, "utf-8"),
  writeFile: (path, content) => { fs.writeFileSync(path, content, "utf-8"); },
  deleteFile: (path) => { fs.unlinkSync(path); },
  fileIdentity: (resolvedPath) => {
    try {
      const realPath = fs.realpathSync.native(resolvedPath);
      const stat = fs.statSync(realPath);
      return { realPath, dev: stat.dev, ino: stat.ino };
    } catch {
      return null;
    }
  },
};
