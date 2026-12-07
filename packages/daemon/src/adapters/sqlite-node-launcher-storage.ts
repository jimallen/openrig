import type Database from "better-sqlite3";
import type { LaunchGenerations } from "../domain/launch-ledger.js";
import type {
  NodeLaunchCommit,
  NodeLaunchCommitResult,
  NodeLauncherStorage,
} from "../domain/node-launcher.js";
import type { NodeId } from "../domain/node-id.js";
import type { PersonaLaunchWriter } from "../domain/persona-release-drift.js";
import type { RigId } from "../domain/rig-id.js";
import type { SeatWriter } from "../domain/seat/seat-writer.js";
import type { SessionRecords } from "../domain/session-records.js";
import type { Binding, Session } from "../domain/types.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";

export interface SqliteNodeLauncherStorageDeps {
  readonly sessionRecords: SessionRecords;
  readonly launchGenerations: LaunchGenerations;
  readonly seatWriter: SeatWriter;
  readonly personaLaunchWriter?: PersonaLaunchWriter;
}

/**
 * Production SQLite adapter for `NodeLauncherStorage` (workspaces-pocg.9.57, S14 / U12d Slice 3).
 * Owns the single SQLite transaction pairing session registration, transition, binding, held launch-generation
 * application, persona occupant start, optional identity verdict, and `appendEventInTransaction("node.launched")`.
 */
export class SqliteNodeLauncherStorage implements NodeLauncherStorage {
  constructor(
    private readonly db: Database.Database,
    private readonly deps: SqliteNodeLauncherStorageDeps,
  ) {}

  sharesConnectionWith(handle: unknown): boolean {
    return handle === this.db;
  }

  commitNodeLaunch(input: NodeLaunchCommit): NodeLaunchCommitResult {
    return this.db.transaction(() => {
      const session = this.deps.sessionRecords.registerSession(input.nodeId, input.sessionName, {
        kind: input.occupantKind,
        reservedGeneration: input.occupantGeneration,
        freshStart: input.freshStart,
        continuesConversation: input.continuesConversation,
      });
      this.deps.sessionRecords.transition(session.id, "running");
      // workspaces-sl1: the id this launch's hook reported before the row existed lands on it now.
      this.deps.launchGenerations.applyHeld(input.nodeId, session.id, input.occupantGeneration);
      this.deps.sessionRecords.bind(input.nodeId, input.binding);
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
