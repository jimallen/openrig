// The better-sqlite3-backed SeatDirectory (workspaces-f34): the persistence adapter for the domain's SeatDirectory port
// (domain/seat-messaging/pump-ports.ts). It lives here under src/adapters/ as the only code that sees better-sqlite3 for
// the seat directory, per "Where repositories belong" (local/architecture/hexagonal-boundary.md). Seat history facts
// are read by a SQLite adapter; seatRows remains deferred fork debt. Constructed at the composition root and in tests.
import type Database from "better-sqlite3";
import { storedInstantOf } from "../domain/time-values.js";
import { absentTargetWasReplaced, legacyOriginalNode, legacyTargetFate, recordedTargetWasRemoved } from "../domain/seat-messaging/target-node.js";
import { seatRows } from "./sqlite-seat-occupants.js";
import { SqliteSeatHistoryFacts } from "./sqlite-seat-history-facts.js";
import type { GenerationNodeLookup, SeatDirectory, SeatFate } from "../domain/seat-messaging/pump-ports.js";

/**
 * A seat's fate, read from the rig records. Unarchived wins: a rig recreated under the same names is the seat's successor at the same
 * address. A target-aware lookup first identifies messages bound to a replaced node or, for unbound messages, sent before that node existed. This build keeps no record of a successor under a different name, so
 * `successor` is never returned from here; the port carries it for when one exists.
 * With no live row, the seat's rig decides (workspaces-k5id, Jim 2026-12-07 "Return at once", superseding OF-209's vacant wait):
 * a live rig of that name that had the seat (its own event history, SqliteSeatHistoryFacts) means it was removed (`rig remove` / `rig shrink`),
 * so the seat is `gone` immediately ("seat ... was removed from rig ...", with `removedFromRig`) and every open or guard-held message ends
 * undeliverable and returns to its sender; with no live rig and an archived one of that name the seat is `gone` as "archived". When a successor
 * node has already taken the address (`live.length > 0`), the target check runs and returns `removed` (`target_replaced`). A seat that is
 * stopped while its node still exists keeps `live` and waits. Otherwise a seat left without a verdict is `gone`: "no seat ... in rig ..." for a
 * live rig that never had it, else "no seat ... exists".
 */
export class DbSeatDirectory implements SeatDirectory {
  private readonly db: Database.Database;
  private readonly generations: GenerationNodeLookup;
  constructor(db: Database.Database, generations: GenerationNodeLookup) {
    this.db = db;
    this.generations = generations;
  }

  fate(seat: string, target?: Parameters<SeatDirectory["fate"]>[1]): SeatFate {
    const history = new SqliteSeatHistoryFacts(this.db);
    const rows = seatRows(this.db, seat);
    const live = rows.filter((row) => row.archivedAt === null);
    const liveRigs = live.length === 0 ? history.liveRigsNamedBy(seat) : [];
    // workspaces-k5id (Jim, 2026-12-07 "Return at once", superseding OF-209's vacant wait): a seat removed from a live rig
    // (`rig remove` / `rig shrink`) is gone immediately, so open and guard-held messages end undeliverable and return to their
    // senders on the next pass. Once a successor node takes the seat name (`live.length > 0`), `liveRigs` is empty and the
    // target check below returns `removed` (`target_replaced`).
    const removedRig = liveRigs.find((rig) => history.rigHadSeat(rig.id, seat));
    if (removedRig) return { kind: "gone", reason: `seat ${seat} was removed from rig ${removedRig.name}`, removedFromRig: removedRig.name };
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
    if (target?.admitted?.kind === "node") {
      const admittedNodeId = target.admitted.nodeId;
      const admitted = live.find((row) => row.nodeId === admittedNodeId);
      if (admitted) return { kind: "live", occupantGeneration: admitted.occupant, conversation: admitted.conversation, nodeId: admitted.nodeId };
    }
    if (live.length === 1) return { kind: "live", occupantGeneration: live[0]!.occupant, conversation: live[0]!.conversation, nodeId: live[0]!.nodeId };
    if (live.length > 1) return { kind: "ambiguous" };
    if (liveRigs.length > 0) return { kind: "gone", reason: `no seat ${seat} in rig ${liveRigs[0]!.name}` };
    return { kind: "gone", reason: `no seat ${seat} exists` };
  }
}
