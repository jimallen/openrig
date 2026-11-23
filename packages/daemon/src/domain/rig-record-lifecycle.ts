// Rig record lifecycle (workspaces-pocg.8 F3; build-arch's review F3 of release-7 c4d904721).
//
// A rig record is archived, unarchived or deleted. Each transition is a short sequence: check the precondition, commit the rig.<verb> event
// together with the change to the record (one transaction), then tell the subscribers, then do what follows from it. That sequence used to be
// assembled by HTTP handlers (routes/rigs.ts) and, for delete, twice more inside the teardown orchestrator and the lifecycle service. It lives
// here once; a caller supplies the ports, and gets a typed outcome with no status, body or wording in it.
//
// Rules:
//   - A running or degraded rig is not archived unless forced: archiving would hide a rig with live seats from the default view. A seat that
//     the store says is running but whose terminal is confirmed gone does not count as running (it is attention_required).
//   - The event and the change to the record are one transaction: if either fails, neither happened and nobody is told.
//   - Subscribers are told only after the commit. After an archive that changed something the rig's session rows are reconciled first, best
//     effort (the next boot reconcile retries a failure); after a delete the removed seats' simulators are erased, last.
//   - Unarchiving checks that no pda agent would be driven by two seats (the repository owns that rule) in the same transaction as the write.
import type { EventBus } from "./event-bus.js";
import { deriveRigLifecycleState } from "./ps-projection.js";
import type { RigRepository } from "./rig-repository.js";
import type { Committed, PdaConflicts, RigRecords, UnarchiveCommitted } from "./rig-records.js";
import type { RemovedSeat } from "./simulator-lifecycle.js";
import { identityVerdictConfirmsSessionMissing, type NodeLifecycleState, type PersistedEvent, type RigLifecycleState } from "./types.js";
import type { RigId } from "./rig-id.js";

// ---- the precondition ---------------------------------------------------------------------------------------------------------------

/** What the rig's seats say about themselves: the part of a node's inventory the archive rule reads. */
export interface RigSeatState {
  lifecycleState: NodeLifecycleState;
  storedSessionStatus?: string | null | undefined;
  identityVerdict?: Parameters<typeof identityVerdictConfirmsSessionMissing>[0];
}

/** The rig's lifecycle as the archive rule reads it: a stored running session with confirmed absence counts as attention_required. */
export function rigStateForArchive(seats: readonly RigSeatState[]): RigLifecycleState {
  return deriveRigLifecycleState(seats.map((seat) =>
    seat.storedSessionStatus === "running" && identityVerdictConfirmsSessionMissing(seat.identityVerdict) ? "attention_required" : seat.lifecycleState));
}

export type ArchivePrecondition = { kind: "proceed" } | { kind: "live_rig"; lifecycleState: "running" | "degraded" };

export function archivePrecondition(lifecycleState: RigLifecycleState, force: boolean): ArchivePrecondition {
  if ((lifecycleState === "running" || lifecycleState === "degraded") && !force) return { kind: "live_rig", lifecycleState };
  return { kind: "proceed" };
}

// ---- ports --------------------------------------------------------------------------------------------------------------------------

/** The rig records. */
export interface RigDirectory { find(rigId: RigId): { name: string } | null }
/** What the rig's seats say, read when the archive rule needs it. */
export interface RigStates { seats(rigId: RigId): RigSeatState[] }

export type { Committed } from "./rig-records.js";
/** Each transition's atomic commit: the event and the change to the record, or neither. Archive and unarchive are the RigRecords port's
 *  (workspaces-pocg.9 U12a-1a); delete is still composed here until U12a-1b. */
export interface RigRecordTransitions {
  archive(rigId: RigId): Committed;
  unarchive(rigId: RigId): UnarchiveCommitted;
  delete(rigId: RigId): PersistedEvent;
}
/** Tells subscribers of a committed event. TRANSITIONAL `sharesConnectionWith`: whether the bus reads its log on `handle` (the connection the records were committed on), so a bus on another connection is refused, not silently deaf (deleted at U12d). */
export interface LifecycleBroadcast { notify(event: PersistedEvent): void; sharesConnectionWith(handle: object): boolean }
/** The event bus as the lifecycle's broadcast: subscribers are told after the commit. */
export const broadcastOver = (eventBus: EventBus): LifecycleBroadcast => ({ notify: (event) => { eventBus.notifySubscribers(event); }, sharesConnectionWith: (handle) => eventBus.db === handle });
export interface ArchivedRigReconciler { reconcile(rigId: RigId): Promise<unknown> }
export interface SeatSimulators {
  seatsForRemoval(rigId: RigId): RemovedSeat[];
  eraseForRemovedSeats(seats: RemovedSeat[], reason: "rig_deleted"): unknown;
}

// ---- the transitions ----------------------------------------------------------------------------------------------------------------

export type ArchiveOutcome =
  | { kind: "not_found" }
  | { kind: "live_rig"; rigName: string; lifecycleState: "running" | "degraded" }
  | { kind: "archived"; changed: boolean }
  /** The archive is committed and its event is stored; telling the subscribers failed. */
  | { kind: "notify_failed" };

export async function archiveRigRecord(
  ports: { rigs: RigDirectory; states: RigStates; transitions: RigRecordTransitions; broadcast: LifecycleBroadcast; reconciler?: ArchivedRigReconciler },
  rigId: RigId, request: { force: boolean },
): Promise<ArchiveOutcome> {
  const rig = ports.rigs.find(rigId);
  if (!rig) return { kind: "not_found" };
  const precondition = archivePrecondition(rigStateForArchive(ports.states.seats(rigId)), request.force);
  if (precondition.kind === "live_rig") return { kind: "live_rig", rigName: rig.name, lifecycleState: precondition.lifecycleState };
  const committed = ports.transitions.archive(rigId);
  // An archived rig must not keep session rows that read running for hosts that are gone. Best effort, after the commit.
  if (committed.changed && ports.reconciler) {
    try { await ports.reconciler.reconcile(rigId); } catch { /* the archive itself succeeded; the next boot reconcile retries */ }
  }
  try {
    if (committed.event) ports.broadcast.notify(committed.event);
    return { kind: "archived", changed: committed.changed };
  } catch {
    return { kind: "notify_failed" };
  }
}

export type UnarchiveOutcome =
  | { kind: "not_found" }
  | { kind: "pda_conflict"; rigName: string; conflicts: PdaConflicts }
  | { kind: "unarchived"; changed: boolean };

export function unarchiveRigRecord(
  ports: { rigs: RigDirectory; transitions: RigRecordTransitions; broadcast: LifecycleBroadcast },
  rigId: RigId,
): UnarchiveOutcome {
  const rig = ports.rigs.find(rigId);
  if (!rig) return { kind: "not_found" };
  const restored = ports.transitions.unarchive(rigId);
  if (!restored.ok) return { kind: "pda_conflict", rigName: rig.name, conflicts: restored.conflicts };
  if (restored.event) ports.broadcast.notify(restored.event);
  return { kind: "unarchived", changed: restored.changed };
}

/** The seats whose simulators go with the rig: read while the rig is still there, BEFORE anything is deleted. */
export function seatsRemovedWith(simulators: SeatSimulators | undefined, rigId: RigId): RemovedSeat[] {
  return simulators?.seatsForRemoval(rigId) ?? [];
}

/**
 * Delete a rig record that the caller knows exists. The seats are read first (their simulators go after the record does), the event and the
 * delete are one transaction, the subscribers are told, and the removed seats' simulators are erased last (not awaited: it never throws).
 * A caller that must fix the set EARLIER than this call (the DELETE route reads it before it waits for the seat lifecycle guard, so a seat added
 * during the wait is not erased) passes what it read; the other two sites read at the call, as they always did.
 */
export function deleteRigRecord(
  ports: { transitions: Pick<RigRecordTransitions, "delete">; broadcast: LifecycleBroadcast; simulators?: SeatSimulators },
  rigId: RigId,
  removedSeats: RemovedSeat[] = seatsRemovedWith(ports.simulators, rigId),
): void {
  ports.broadcast.notify(ports.transitions.delete(rigId));
  void ports.simulators?.eraseForRemovedSeats(removedSeats, "rig_deleted");
}

// ---- the transitions over the repository and the event bus --------------------------------------------------------------------------

/** One unit of work: better-sqlite3's database satisfies it. */
export interface UnitOfWork { transaction<R>(fn: () => R): () => R }

/** The three transitions over the RigRecords port (archive, unarchive) and the delete commit below. */
export function rigRecordTransitionsOver(rigRecords: RigRecords, deletion: Pick<RigRecordTransitions, "delete">): RigRecordTransitions {
  return { archive: (rigId) => rigRecords.archiveRig(rigId), unarchive: (rigId) => rigRecords.unarchiveRig(rigId), delete: deletion.delete };
}

/** TRANSITIONAL (U12a-1b moves it behind RigRecords): the delete commit, over the rig repository and the event bus. The event and the delete are one transaction. */
export function rigRecordDeletion(deps: { unitOfWork: UnitOfWork; eventBus: EventBus; rigRepo: RigRepository }): Pick<RigRecordTransitions, "delete"> {
  const { unitOfWork, eventBus, rigRepo } = deps;
  return {
    delete: (rigId) => unitOfWork.transaction(() => {
      const event = eventBus.persistWithinTransaction({ type: "rig.deleted", rigId });
      rigRepo.deleteRig(rigId);
      return event;
    })(),
  };
}
