// The better-sqlite3-backed SeatDirectory (workspaces-f34): the persistence adapter for the domain's SeatDirectory port
// (domain/seat-messaging/pump-ports.ts). It lives here under src/adapters/ as the only code that sees better-sqlite3 for
// the seat directory, per "Where repositories belong" (local/architecture/hexagonal-boundary.md); src/db/ stays the schema.
// Moved out of the domain so the domain no longer names Database.Database; the query helpers it calls (seatRows,
// liveRigsNamedBy, rigHadSeat) stay in the domain and take the Database handle to run SQL — themselves deferred fork debt
// (hexagonal-boundary.md), which an adapter may depend on. Constructed at the composition root (startup.ts) and in the
// seat-messaging tests.
import type Database from "better-sqlite3";
import { storedInstantOf } from "../domain/time-values.js";
import { absentTargetWasReplaced, legacyOriginalNode, legacyTargetFate, recordedTargetWasRemoved } from "../domain/seat-messaging/target-node.js";
import { seatRows } from "../domain/seat-messaging/seat-occupant.js";
import { liveRigsNamedBy, rigHadSeat } from "../domain/seat-messaging/seat-history.js";
import type { GenerationNodeLookup, SeatDirectory, SeatFate } from "../domain/seat-messaging/pump-ports.js";

/**
 * A seat's fate, read from the rig records. Unarchived wins: a rig recreated under the same names is the seat's successor at the same
 * address. A target-aware lookup first identifies messages bound to a removed node or, for unbound messages, sent before that node existed. This build keeps no record of a successor under a different name, so
 * `successor` is never returned from here; the port carries it for when one exists.
 * With no live row, the seat's rig decides (OF-209, Jim 2026-11-01, and 2026-11-28 for bound messages): a live rig of that name that had the seat (its
 * own event history, seat-history.ts) means it was removed (`rig remove`), so the seat is `vacant` and every message, bound or not, waits for a successor;
 * with no live rig and an archived one of that name the seat is `gone` as "archived". Otherwise the target check runs first, and a seat left without a
 * verdict is `gone`: "no seat ... in rig ..." for a live rig that never had it, else "no seat ... exists".
 */
export class DbSeatDirectory implements SeatDirectory {
  constructor(private readonly db: Database.Database, private readonly generations: GenerationNodeLookup) {}

  fate(seat: string, target?: Parameters<SeatDirectory["fate"]>[1]): SeatFate {
    const rows = seatRows(this.db, seat);
    const live = rows.filter((row) => row.archivedAt === null);
    const liveRigs = live.length === 0 ? liveRigsNamedBy(this.db, seat) : [];
    // OF-209 (Jim, 2026-11-28 11:18Z): a seat removed from a RUNNING rig waits, ahead of any target check, so a bound message is not returned while its
    // rig runs; it goes back once a successor exists (the target check below, on the next look) or the rig is archived (the next line). Every other
    // seat with no live row still takes the target check first, so a message bound to a node that no longer exists is refused, never sent.
    if (liveRigs.some((rig) => rigHadSeat(this.db, rig.id, seat))) return { kind: "vacant", rig: liveRigs[0]!.name };
    if (live.length === 0 && liveRigs.length === 0 && rows.length > 0) return { kind: "gone", reason: `rig ${rows[0]!.rig} is archived` };
    if (target) {
      const currentNode = live.length === 1 ? live[0]!.nodeId : null;
      if (target.admitted && target.admitted.kind !== "unrecorded") {
        if (absentTargetWasReplaced(target.admitted, live.length > 0)) return { kind: "removed", reason: `the node for ${seat} was not present at admission` };
        const originalExists = target.admitted.kind !== "node" || this.db.prepare("SELECT 1 FROM nodes WHERE id = ?").get(target.admitted.nodeId) !== undefined;
        if (recordedTargetWasRemoved(target.admitted, currentNode, originalExists)) return { kind: "removed", reason: `the target node for ${seat} was replaced` };
      } else {
        const generationNode = target.generation === null ? null : this.generations.nodeOfGeneration(target.generation);
        const previousNode = target.previousOccupant && target.previousOccupant !== "unknown" ? this.generations.nodeOfGeneration(target.previousOccupant) : null;
        const originalNode = legacyOriginalNode(generationNode, previousNode, target.guardNodeId ?? null);
        const node = currentNode === null ? undefined : this.db.prepare("SELECT created_at AS createdAt FROM nodes WHERE id = ?").get(currentNode) as { createdAt: string } | undefined;
        const originalExists = originalNode !== null && this.db.prepare("SELECT 1 FROM nodes WHERE id = ?").get(originalNode) !== undefined;
        const legacyFate = legacyTargetFate({ generation: target.generation, generationNode, originalNode, originalExists, currentNode,
          acceptedAt: target.acceptedAt, currentNodeCreatedAt: node ? storedInstantOf(node.createdAt) : null });
        if (legacyFate === "removed") return { kind: "removed", reason: `the target node for ${seat} was replaced` };
        if (legacyFate === "possibly_removed") {
          return { kind: "removed", reason: `the node for ${seat} may have been replaced` };
        }
      }
    }
    if (live.length === 1) return { kind: "live", occupantGeneration: live[0]!.occupant, conversation: live[0]!.conversation, nodeId: live[0]!.nodeId };
    if (live.length > 1) return { kind: "unknown" };
    if (liveRigs.length > 0) return { kind: "gone", reason: `no seat ${seat} in rig ${liveRigs[0]!.name}` };
    return { kind: "gone", reason: `no seat ${seat} exists` };
  }
}
