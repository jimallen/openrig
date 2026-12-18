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
import type { EventBus } from "./event-bus.js";
import { deriveRigLifecycleState } from "./ps-projection.js";
import type { Committed, ImportedSpec, RigRecords, UnarchiveCommitted } from "./rig-records.js";
import type { RemovedSeat } from "./simulator-lifecycle.js";
import type { NodeLifecycleState, RigLifecycleState } from "./lifecycle-state-types.js";
import type { PersistedEvent } from "./rig-event-types.js";
import { identityVerdictConfirmsSessionMissing } from "./seat/ports.js";
import type { RigId } from "./rig-id.js";
import type { NodeId } from "./node-id.js";
import { DeliveryGuardError } from "./seat-delivery-guard.js";

/** Outbound lifecycle lease boundary (SeatDeliveryGuard subset) for whole-rig transitions. */
export interface RigLifecycleLease {
  ownsLifecycle(nodeId: NodeId): boolean;
  lifecycle<T>(nodeIds: NodeId[], fn: () => Promise<T>): Promise<T>;
}

type RigLifecycleLeaseStep<T> =
  | { readonly done: true; readonly value: T }
  | { readonly done: false };

/**
 * INV-RIG-LIFECYCLE-LEASE (workspaces-jjsga, F263/F264/F265): whole-rig destructive or state-changing
 * transitions acquire a lifecycle lease over every current node of the rig, re-checking after the wait
 * in case seats were added or removed concurrently, and invoke `fn` only once every surviving node of
 * the rig is leased (or the rig has no remaining nodes / no longer exists). When a seat is added while
 * waiting, the current lease is released before re-acquiring the expanded sorted node set so concurrent
 * rig-wide operations never deadlock on out-of-order lock acquisition.
 */
export async function withRigLifecycleLease<T>(
  guard: RigLifecycleLease | undefined,
  readNodeIds: () => readonly NodeId[] | null,
  fn: () => Promise<T>,
): Promise<T> {
  if (!guard) return fn();
  for (;;) {
    const ids = readNodeIds();
    if (!ids || ids.length === 0) return fn();
    const unheld = ids.filter((id) => !guard.ownsLifecycle(id));
    if (unheld.length === 0) return fn();
    const leased = new Set(ids);
    try {
      const step = await guard.lifecycle<RigLifecycleLeaseStep<T>>([...ids], async () => {
        const current = readNodeIds();
        if (current?.some((id) => !leased.has(id) && !guard.ownsLifecycle(id))) {
          return { done: false };
        }
        return { done: true, value: await fn() };
      });
      if (step.done) return step.value;
    } catch (err) {
      // If a concurrent DELETE or seat removal deleted a node while we queued on its lease,
      // re-read the rig's current node set: either the rig is gone (run fn so caller sees not_found)
      // or retry on the surviving nodes.
      if (err instanceof DeliveryGuardError && err.code === "guard_target_unknown") {
        const after = readNodeIds();
        if (!after || after.length === 0) return fn();
        if (after.length !== ids.length || after.some((id, idx) => id !== ids[idx])) {
          continue;
        }
      }
      throw err;
    }
  }
}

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

/** The rig records. `nodeIds`, when supplied, enables INV-RIG-LIFECYCLE-LEASE serialization. */
export interface RigDirectory { find(rigId: RigId): { name: string; nodeIds?: readonly NodeId[] | undefined } | null }
/** What the rig's seats say, read when the archive rule needs it. */
export interface RigStates { seats(rigId: RigId): RigSeatState[] }

export type { Committed } from "./rig-records.js";
/** Each transition's atomic commit: the event and the change to the record, or neither: the RigRecords port's (workspaces-pocg.9 U12a-1a, 1b). */
export interface RigRecordTransitions {
  archive(rigId: RigId): Committed;
  unarchive(rigId: RigId): UnarchiveCommitted;
  delete(rigId: RigId): Committed;
  /** A rig up's roster and `rig.imported`, one commit (workspaces-43k2.34). */
  imported(rigId: RigId, roster: readonly NodeId[], spec: ImportedSpec): PersistedEvent[];
}
/** Tells subscribers of a committed event after the commit. */
export interface LifecycleBroadcast { notify(event: PersistedEvent): void }
/** The event bus as the lifecycle's broadcast: subscribers are told after the commit. */
export const broadcastOver = (eventBus: EventBus): LifecycleBroadcast => ({ notify: (event) => { eventBus.notifySubscribers(event); } });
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
  ports: {
    rigs: RigDirectory;
    states: RigStates;
    transitions: RigRecordTransitions;
    broadcast: LifecycleBroadcast;
    reconciler?: ArchivedRigReconciler;
    lifecycleGuard?: RigLifecycleLease | undefined;
  },
  rigId: RigId, request: { force: boolean },
): Promise<ArchiveOutcome> {
  // INV-RIG-LIFECYCLE-LEASE (workspaces-jjsga, F263): serialize archive against in-flight seat launches
  // and re-read rig existence + live seat state once every current node's lifecycle lease is held.
  return withRigLifecycleLease(
    ports.lifecycleGuard,
    () => ports.rigs.find(rigId)?.nodeIds ?? null,
    async () => {
      const rig = ports.rigs.find(rigId);
      if (!rig) return { kind: "not_found" };
      const precondition = archivePrecondition(rigStateForArchive(ports.states.seats(rigId)), request.force);
      if (precondition.kind === "live_rig") return { kind: "live_rig", rigName: rig.name, lifecycleState: precondition.lifecycleState };
      const committed = ports.transitions.archive(rigId);
      return await afterArchiveCommitted(ports, rigId, committed) === "told" ? { kind: "archived", changed: committed.changed } : { kind: "notify_failed" };
    },
  );
}

/**
 * What follows an archive once it is committed, wherever it was committed: `rig archive` above, and the generation swap of a YAML import
 * (workspaces-7qaq), whose archive commits inside the swap's own transaction. The rig's session rows are reconciled first, best effort, then
 * the subscribers are told. "notify_failed": the archive and its event are stored; telling the subscribers failed.
 */
export async function afterArchiveCommitted(
  ports: { broadcast: LifecycleBroadcast; reconciler?: ArchivedRigReconciler | undefined },
  rigId: RigId, committed: Committed,
): Promise<"told" | "notify_failed"> {
  // An archived rig must not keep session rows that read running for hosts that are gone. Best effort, after the commit.
  if (committed.changed && ports.reconciler) {
    try { await ports.reconciler.reconcile(rigId); } catch { /* the archive itself succeeded; the next boot reconcile retries */ }
  }
  try {
    if (committed.event) ports.broadcast.notify(committed.event);
    return "told";
  } catch {
    return "notify_failed";
  }
}

export type UnarchiveOutcome =
  | { kind: "not_found" }
  | { kind: "unarchived"; changed: boolean };

export function unarchiveRigRecord(
  ports: { rigs: RigDirectory; transitions: Pick<RigRecordTransitions, "unarchive">; broadcast: LifecycleBroadcast },
  rigId: RigId,
): UnarchiveOutcome {
  const rig = ports.rigs.find(rigId);
  if (!rig) return { kind: "not_found" };
  const restored = ports.transitions.unarchive(rigId);
  if (restored.event) ports.broadcast.notify(restored.event);
  return { kind: "unarchived", changed: restored.changed };
}

/** The seats whose simulators go with the rig: read while the rig is still there, BEFORE anything is deleted. */
export function seatsRemovedWith(simulators: SeatSimulators | undefined, rigId: RigId): RemovedSeat[] {
  return simulators?.seatsForRemoval(rigId) ?? [];
}

/**
 * INV-RIG-DELETE-HONEST (workspaces-jjsga, F272): delete a rig record atomically, telling subscribers
 * and erasing simulators ONLY when a row was actually deleted (`changed === true`).
 */
export function deleteRigRecord(
  ports: { transitions: Pick<RigRecordTransitions, "delete">; broadcast: LifecycleBroadcast; simulators?: SeatSimulators | undefined },
  rigId: RigId,
  removedSeats: RemovedSeat[] = seatsRemovedWith(ports.simulators, rigId),
): Committed {
  const committed = ports.transitions.delete(rigId);
  if (committed.event) ports.broadcast.notify(committed.event);
  if (committed.changed) void ports.simulators?.eraseForRemovedSeats(removedSeats, "rig_deleted");
  return committed;
}

export type DeleteRigOutcome = { kind: "not_found" } | { kind: "deleted"; changed: boolean };

/**
 * INV-RIG-LIFECYCLE-LEASE & INV-RIG-DELETE-HONEST (workspaces-jjsga, F265/F272): acquire a rig-wide
 * recursive lifecycle lease over every current node of the rig, re-read rig existence after the wait,
 * and delete atomically (emitting `rig.deleted` at most once when `changes > 0`).
 */
export async function deleteRigRecordWithLease(
  ports: {
    rigs: RigDirectory;
    transitions: Pick<RigRecordTransitions, "delete">;
    broadcast: LifecycleBroadcast;
    simulators?: SeatSimulators | undefined;
    lifecycleGuard?: RigLifecycleLease | undefined;
  },
  rigId: RigId,
  preReadRemovedSeats?: RemovedSeat[],
): Promise<DeleteRigOutcome> {
  if (!ports.rigs.find(rigId)) return { kind: "not_found" };
  return withRigLifecycleLease(
    ports.lifecycleGuard,
    () => ports.rigs.find(rigId)?.nodeIds ?? null,
    () => {
      if (!ports.rigs.find(rigId)) return Promise.resolve<DeleteRigOutcome>({ kind: "not_found" });
      const removedSeats = preReadRemovedSeats ?? seatsRemovedWith(ports.simulators, rigId);
      const committed = deleteRigRecord(ports, rigId, removedSeats);
      return Promise.resolve<DeleteRigOutcome>(committed.changed ? { kind: "deleted", changed: true } : { kind: "not_found" });
    },
  );
}

// ---- the transitions over the RigRecords port --------------------------------------------------------------------------

/** The transitions over the RigRecords port: each is one atomic commit of the record and its events. */
export function rigRecordTransitionsOver(rigRecords: RigRecords): RigRecordTransitions {
  return {
    archive: (rigId) => rigRecords.archiveRig(rigId),
    unarchive: (rigId) => rigRecords.unarchiveRig(rigId),
    delete: (rigId) => rigRecords.deleteRig(rigId),
    imported: (rigId, roster, spec) => rigRecords.recordImported(rigId, roster, spec),
  };
}
