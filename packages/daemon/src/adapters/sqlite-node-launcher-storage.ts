import type Database from "better-sqlite3";
import type { LaunchGenerations } from "../domain/launch-ledger.js";
import { archivedRigRefusal } from "../domain/archived-rig.js";
import {
  RigArchivedLaunchError,
  type NodeLaunchCommit,
  type NodeLaunchCommitResult,
  type NodeLauncherStorage,
} from "../domain/node-launcher.js";
import type { NodeId } from "../domain/node-id.js";
import type { PersonaLaunchWriter } from "../domain/persona-release-drift.js";
import type { RigId } from "../domain/rig-id.js";
import { seatId, type SeatId } from "../domain/seat/seat.js";
import type { SeatWriter } from "../domain/seat/seat-writer.js";
import type { SessionRecords } from "../domain/session-records.js";
import type { Binding, Session } from "../domain/types.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";
import { SqliteSeatReader } from "./sqlite-seat-reader.js";

export interface SqliteNodeLauncherStorageDeps {
  readonly sessionRecords: SessionRecords;
  readonly launchGenerations: LaunchGenerations;
  readonly seatWriter: SeatWriter;
  readonly personaLaunchWriter?: PersonaLaunchWriter | undefined;
}

/**
 * Production SQLite adapter for `NodeLauncherStorage` (workspaces-pocg.9.57, S14 / U12d Slice 3).
 * Owns the single SQLite transaction pairing session registration, transition, binding, held launch-generation
 * application, persona occupant start, optional identity verdict, and `appendEventInTransaction("node.launched")`.
 */
export class SqliteNodeLauncherStorage implements NodeLauncherStorage {
  private readonly db: Database.Database;
  private readonly deps: SqliteNodeLauncherStorageDeps;
  private readonly seatReader: SqliteSeatReader;

  constructor(
    db: Database.Database,
    deps: SqliteNodeLauncherStorageDeps,
  ) {
    this.db = db;
    this.deps = deps;
    this.seatReader = new SqliteSeatReader(db);
  }

  readLaunchOccupancy(id: SeatId): ReturnType<SqliteSeatReader["launchOccupancy"]> {
    return this.seatReader.launchOccupancy(id);
  }

  commitNodeLaunch(input: NodeLaunchCommit): NodeLaunchCommitResult {
    return this.db.transaction(() => {
      // INV-ARCHIVED-RIG-NO-LAUNCH (workspaces-jjsga, F263): re-check rigs.archived_at inside the commit
      // transaction so a concurrent archive cannot end up with a running session, live binding, or active credential.
      const archived = archivedRigRefusal({
        findRigById: (id) => {
          const row = this.db.prepare("SELECT id, name, archived_at FROM rigs WHERE id = ?").get(id);
          if (typeof row !== "object" || row === null || !("name" in row) || !("archived_at" in row)) return null;
          const name = typeof row.name === "string" ? row.name : "";
          return { rig: { id, name }, archived: row.archived_at !== null };
        },
      }, input.rigId);
      if (archived) throw new RigArchivedLaunchError(archived);

      // SEAT-INV-1 (workspaces-3lrr, CoS ruling A): the launched row is registered and moved to running through the seat writer, which
      // refuses it while the seat has a live row (a row that appeared after the launcher's early check is now refused, not doubled), and
      // supersedes the seat's parked (detached) rows first (SEAT-INV-3, workspaces-5rq6).
      const registered = this.deps.seatWriter.registerOccupant(seatId(input.rigId, input.logicalId), {
        kind: "launched",
        sessionName: input.sessionName,
        options: {
          kind: input.occupantKind,
          reservedGeneration: input.occupantGeneration,
          freshStart: input.freshStart,
          continuesConversation: input.continuesConversation,
        },
      });
      if (registered.kind === "refused") throw new Error(`NodeLauncher: launch refused (${registered.reason})`);
      if (registered.kind === "no-seat") throw new Error(`NodeLauncher: seat ${input.logicalId} not found when launching`);
      const session = registered.session;
      // workspaces-sl1: the id this launch's hook reported before the row existed lands on it now.
      this.deps.launchGenerations.applyHeld(input.nodeId, session.id, input.occupantGeneration);
      // SEAT-INV-2: route the launch binding write through SeatWriter inside this transaction.
      const bound = this.deps.seatWriter.bindTo(seatId(input.rigId, input.logicalId), {
        attachmentKind: input.binding.attachmentType,
        tmuxSession: input.binding.tmuxSession ?? null,
        tmuxWindow: input.binding.tmuxWindow ?? null,
        tmuxPane: input.binding.tmuxPane ?? null,
        terminalAddress: input.binding.terminalAddress ?? null,
        externalSessionName: input.binding.externalSessionName ?? null,
      });
      if (bound.kind === "refused") {
        throw new Error(`NodeLauncher: binding refused (${bound.reason})`);
      }
      if (bound.kind === "no-seat") {
        throw new Error(`NodeLauncher: seat ${input.logicalId} not found when binding`);
      }
      try {
        this.deps.personaLaunchWriter?.beginOccupant(input.nodeId, session.id);
      } catch (error) {
        console.error(`[openrig] persona launch identity unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (input.buildIdentityVerdict) {
        const verdict = input.buildIdentityVerdict(session.id);
        this.deps.seatWriter.recordIdentityVerdict(verdict.seatId, verdict.identity);
      }
      const persistedEvent = appendEventInTransaction(this.db, {
        type: "node.launched",
        rigId: input.rigId,
        nodeId: input.nodeId,
        logicalId: input.logicalId,
        sessionName: input.sessionName,
      });
      return { sessionId: session.id, persistedEvent };
    })();
  }

  readLaunchedSession(rigId: RigId, nodeId: NodeId, sessionId: string): {
    readonly session: Session | undefined;
    readonly binding: Binding | null;
  } {
    const sessions = this.deps.sessionRecords.sessionsOfRig(rigId);
    const session = sessions.find((s) => s.id === sessionId);
    const binding = this.deps.sessionRecords.bindingOf(nodeId);
    return { session, binding };
  }
}
