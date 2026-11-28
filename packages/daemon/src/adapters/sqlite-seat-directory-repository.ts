// The better-sqlite3-backed SeatDirectory (workspaces-f34): the persistence adapter for the domain's SeatDirectory port
// (domain/seat-messaging/pump-ports.ts). It lives here under src/adapters/ as the only code that sees better-sqlite3 for
// the seat directory, per "Where repositories belong" (local/architecture/hexagonal-boundary.md); src/db/ stays the schema.
// Moved out of the domain so the domain no longer names Database.Database; the query helpers it calls (seatRows,
// liveRigsNamedBy, rigHadSeat) stay in the domain and take the Database handle to run SQL — themselves deferred fork debt
// (hexagonal-boundary.md), which an adapter may depend on. Constructed at the composition root (startup.ts) and in the
// seat-messaging tests.
import type Database from "better-sqlite3";
import { storedInstantOf } from "../domain/time-values.js";
import { recordedTargetWasRemoved, targetNodeWasRemoved } from "../domain/seat-messaging/target-node.js";
import { seatRows } from "../domain/seat-messaging/seat-occupant.js";
import { liveRigsNamedBy, rigHadSeat } from "../domain/seat-messaging/seat-history.js";
import type { GenerationNodeLookup, SeatDirectory, SeatFate } from "../domain/seat-messaging/pump-ports.js";

/**
 * A seat's fate, read from the rig records. Unarchived wins: a rig recreated under the same names is the seat's successor at the same
 * address. A target-aware lookup first identifies messages bound to a removed node or, for unbound messages, sent before that node existed. This build keeps no record of a successor under a different name, so
 * `successor` is never returned from here; the port carries it for when one exists.
 * With no live row, the seat's rig decides (OF-209, Jim 2026-11-01): a live rig of that name that had the seat (its own event history, seat-history.ts) means
 * it was removed (`rig remove`), so the seat is `vacant`; unbound messages wait for a successor; a live rig that never had it makes the seat `gone` with
 * "no seat ... in rig ...". Only when no live rig carries the name does an archived rig of that name make it `gone` as "archived".
 */
export class DbSeatDirectory implements SeatDirectory {
  constructor(private readonly db: Database.Database, private readonly generations: GenerationNodeLookup) {}

  fate(seat: string, target?: Parameters<SeatDirectory["fate"]>[1]): SeatFate {
    const rows = seatRows(this.db, seat);
    const live = rows.filter((row) => row.archivedAt === null);
    if (target) {
      const currentNode = live.length === 1 ? live[0]!.nodeId : null;
      if (target.admitted && target.admitted.kind !== "unrecorded") {
        if (target.admitted.kind === "noLocalNode" && currentNode !== null) return { kind: "removed", reason: `the node for ${seat} was not present at admission` };
        const originalExists = target.admitted.kind !== "node" || this.db.prepare("SELECT 1 FROM nodes WHERE id = ?").get(target.admitted.nodeId) !== undefined;
        if (recordedTargetWasRemoved(target.admitted, currentNode, originalExists)) return { kind: "removed", reason: `the node for ${seat} was removed` };
      } else {
        const generationNode = target.generation === null ? null : this.generations.nodeOfGeneration(target.generation);
        const previousNode = target.previousOccupant && target.previousOccupant !== "unknown" ? this.generations.nodeOfGeneration(target.previousOccupant) : null;
        const originalNode = generationNode ?? previousNode ?? target.guardNodeId ?? null;
        const node = currentNode === null ? undefined : this.db.prepare("SELECT created_at AS createdAt FROM nodes WHERE id = ?").get(currentNode) as { createdAt: string } | undefined;
        if (target.generation !== null && generationNode === null) return { kind: "removed", reason: `the node for ${seat} was removed` };
        if (originalNode !== null && (this.db.prepare("SELECT 1 FROM nodes WHERE id = ?").get(originalNode) === undefined || (currentNode !== null && originalNode !== currentNode))) return { kind: "removed", reason: `the node for ${seat} was removed` };
        if (originalNode === null && (currentNode === null || target.acceptedAt === null || !node || targetNodeWasRemoved({ generation: null, generationNode: null, currentNode, acceptedAt: target.acceptedAt, currentNodeCreatedAt: storedInstantOf(node.createdAt) }))) {
          return { kind: "removed", reason: `the node for ${seat} may have been replaced` };
        }
      }
    }
    if (live.length === 1) return { kind: "live", occupantGeneration: live[0]!.occupant, conversation: live[0]!.conversation, nodeId: live[0]!.nodeId };
    if (live.length > 1) return { kind: "unknown" };
    const liveRigs = liveRigsNamedBy(this.db, seat);
    if (liveRigs.length > 0) {
      // The seat's rig runs but nobody answers to the seat. If that rig had the seat it was removed, and a successor may come; if it never did (a typo, or
      // a seat only an archived rig of the same name had), nothing will ever arrive, and the reason says so.
      if (liveRigs.some((rig) => rigHadSeat(this.db, rig.id, seat))) return { kind: "vacant", rig: liveRigs[0]!.name };
      return { kind: "gone", reason: `no seat ${seat} in rig ${liveRigs[0]!.name}` };
    }
    if (rows.length > 0) return { kind: "gone", reason: `rig ${rows[0]!.rig} is archived` };
    return { kind: "gone", reason: `no seat ${seat} exists` };
  }
}
