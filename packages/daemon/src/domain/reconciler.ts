import type { RigId } from "./rig-id.js";
import type { SessionLifecycle } from "./seat-terminal.js";
import { isInactiveSessionStatus } from "./session-status.js";
import type { NodeId } from "./node-id.js";
import type { SessionName } from "./session-name.js";
import type { PersistedEvent } from "./rig-event-types.js";

/** What this file needs of a seat's terminal: SessionLifecycle (domain/seat-terminal.ts). */
type SeatTerminal = SessionLifecycle;

/** Minimum session facts needed by rig boot reconciliation. */
export interface ReconcileRigSession {
  readonly id: string;
  readonly nodeId: NodeId;
  readonly sessionName: SessionName;
  readonly status: string;
}

/** Active session row belonging to an archived rig, in domain vocabulary (HEX-002). */
export interface ArchivedActiveSession {
  readonly id: string;
  readonly nodeId: NodeId;
  readonly sessionName: SessionName;
  readonly rigId: RigId;
}

/** Identity facts recorded when reconciliation detaches a missing host session. */
export interface SessionDetachTarget {
  readonly sessionId: string;
  readonly rigId: RigId;
  readonly nodeId: NodeId;
  readonly sessionName: SessionName;
}

/**
 * Atomic session-detachment store port (workspaces-pocg.9.55, S12 / U12d Slice 1).
 *
 * The adapter owns the transaction pairing `markDetached` with appending `session.detached`
 * so the domain never holds connection-sharing checks, raw transaction callbacks, or
 * `EventBus.persistWithinTransaction`.
 */
export interface ReconcilerRecords {
  listRigSessions(rigId: RigId): readonly ReconcileRigSession[];
  listActiveArchivedSessions(rigId?: RigId): readonly ArchivedActiveSession[];
  /** Atomically marks the session detached and appends `session.detached` in one store transaction. */
  detachSession(target: SessionDetachTarget): PersistedEvent;
  /**
   * Atomically re-checks that the rig is still archived and the session is still active;
   * if so, marks it detached and appends `session.detached` in one store transaction,
   * otherwise returns `null` with zero writes.
   */
  detachArchivedSessionIfStillActive(target: SessionDetachTarget): PersistedEvent | null;
}

/** Post-commit broadcast port for committed detachment events. */
export interface SessionDetachBroadcast {
  notify(event: PersistedEvent): void;
}

export interface ReconcileResult {
  checked: number;
  detached: number;
  errors: { sessionId: string; error: string }[];
}

export interface ReconcilerDeps {
  records: ReconcilerRecords;
  broadcast: SessionDetachBroadcast;
  tmuxAdapter: SeatTerminal;
}

// Only an active/non-terminal session can become detached. In particular,
// superseded rows are occupant history: rewriting one to detached resurrects
// it as a restore candidate and makes the next reboot ambiguous.

export class Reconciler {
  private readonly records: ReconcilerRecords;
  private readonly broadcast: SessionDetachBroadcast;
  private readonly tmuxAdapter: SeatTerminal;

  constructor(deps: ReconcilerDeps) {
    this.records = deps.records;
    this.broadcast = deps.broadcast;
    this.tmuxAdapter = deps.tmuxAdapter;
  }

  async reconcile(rigId: RigId): Promise<ReconcileResult> {
    const sessions = this.records.listRigSessions(rigId);

    let checked = 0;
    let detached = 0;
    const errors: { sessionId: string; error: string }[] = [];

    for (const session of sessions) {
      if (isInactiveSessionStatus(session.status)) {
        continue;
      }

      let alive: boolean;
      try {
        // Boot-time reconciliation against a dead tmux server must still
        // detach stale rows: transport-absence is treated as detachable HERE,
        // by explicit choice at this call site (OPR.0.5.4.2 mini-req 2 — the
        // adapter no longer collapses that decision for its callers).
        const probe = await this.tmuxAdapter.probeSession(session.sessionName);
        alive = probe.state === "present";
        checked++;
      } catch (err) {
        errors.push({
          sessionId: session.id,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }

      if (!alive) {
        try {
          const persistedEvent = this.records.detachSession({
            sessionId: session.id,
            rigId,
            nodeId: session.nodeId,
            sessionName: session.sessionName,
          });
          this.broadcast.notify(persistedEvent);
          detached++;
        } catch (err) {
          errors.push({
            sessionId: session.id,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    return { checked, detached, errors };
  }

  /**
   * OF-177: end the session rows of ARCHIVED rigs whose host session no longer exists.
   *
   * The boot reconcile iterates `listRigs()`, which hides archived rigs, so a rig archived while a
   * seat's row still read `running` (archive allows an attention_required rig) kept that row for
   * ever: it showed as a running seat and was polled for cost. This pass covers those rigs.
   *
   * Stricter than `reconcile()`: only a POSITIVE absence ends a row. A probe that throws, or that
   * reports transport_unavailable (a dead or restarting terminal server), proves nothing about the
   * session, so the row is left for a later pass. Idempotent: ended rows are skipped, and the write
   * re-checks inside the transaction that the rig is still archived and the row still active.
   * Pass `rigId` to scope it to one rig (the archive route); omit it to cover every archived rig.
   */
  async reconcileArchivedRigs(rigId?: RigId): Promise<ReconcileResult> {
    const rows = this.records.listActiveArchivedSessions(rigId);

    let checked = 0;
    let detached = 0;
    const errors: { sessionId: string; error: string }[] = [];
    for (const row of rows) {
      try {
        const probe = await this.tmuxAdapter.probeSession(row.sessionName);
        checked++;
        if (probe.state !== "absent") continue;
        const persisted = this.records.detachArchivedSessionIfStillActive({
          sessionId: row.id,
          rigId: row.rigId,
          nodeId: row.nodeId,
          sessionName: row.sessionName,
        });
        if (persisted) {
          this.broadcast.notify(persisted);
          detached++;
        }
      } catch (err) {
        errors.push({ sessionId: row.id, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return { checked, detached, errors };
  }
}
