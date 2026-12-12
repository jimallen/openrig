// The better-sqlite3-backed SeatDirectory (workspaces-f34): the persistence adapter for the domain's SeatDirectory port
// (domain/seat-messaging/pump-ports.ts). It lives here under src/adapters/ as the only code that sees better-sqlite3 for
// the seat directory, per "Where repositories belong" (local/architecture/hexagonal-boundary.md). Seat history facts
// are read by a SQLite adapter; seatRows remains deferred fork debt. Constructed at the composition root and in tests.
import type Database from "better-sqlite3";
import { storedInstantOf } from "../domain/time-values.js";
import { resolveSeatFate } from "../domain/seat-messaging/seat-fate.js";
import { seatRows } from "./sqlite-seat-occupants.js";
import { SqliteSeatHistoryFacts } from "./sqlite-seat-history-facts.js";
import { rigsHasArchivedAt } from "./sqlite-seat-name-resolver.js";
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
 * live rig that never had it, else "no seat ... exists". Unreadable or contradictory facts return `ambiguous`.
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
    try {
      return resolveSeatFate(seat, target, {
        rows: (name) => {
          if (name.includes("@") && rigsHasArchivedAt(this.db)) {
            const rows = this.db.prepare("SELECT archived_at AS archivedAt FROM rigs WHERE name = ?").all(name.slice(name.lastIndexOf("@") + 1)) as Array<{ archivedAt: unknown }>;
            if (rows.some(row => row.archivedAt !== null && (typeof row.archivedAt !== "string" || storedInstantOf(row.archivedAt) === null))) throw new Error("unreadable rig archive time");
          }
          return seatRows(this.db, name);
        },
        liveRigs: (name) => history.liveRigsNamedBy(name),
        rigHadSeat: (id, name) => {
          if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'").get()) throw new Error("seat history unavailable");
          return history.rigHadSeat(id, name);
        },
        nodeOfGeneration: (generation) => this.generations.nodeOfGeneration(generation),
        nodeExists: (id) => this.db.prepare("SELECT 1 FROM nodes WHERE id = ?").get(id) !== undefined,
        nodeCreatedAt: (id) => {
          const node = this.db.prepare("SELECT created_at AS createdAt FROM nodes WHERE id = ?").get(id) as { createdAt: string } | undefined;
          return node && typeof node.createdAt === "string" ? storedInstantOf(node.createdAt) : null;
        },
      });
    } catch {
      return { kind: "ambiguous" };
    }
  }
}
