// The SQLite adapter of RigRecords (workspaces-pocg.9 U12a-1a). It owns the transaction: the record's change and the event are written
// on one connection, the event through appendEventInTransaction (U7 rule A). The rig repository stays the writer of the rows.
import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { PodRepository } from "../domain/pod-repository.js";
import { SqlitePodRepository } from "./sqlite-pod-repository.js";
import type { RigId } from "../domain/rig-id.js";
import type { RigRepository } from "../domain/rig-repository.js";
import type { Committed, EdgeCommitted, EdgeToAdd, RigRecords, SpecSourceAudit, SpecSourceCommitted, UnarchiveCommitted } from "../domain/rig-records.js";
import type { PersistedEvent } from "../domain/types.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";

export class SqliteRigRecords implements RigRecords {
  private readonly podRepo: PodRepository;

  constructor(private readonly db: Database.Database, private readonly rigRepo: RigRepository) {
    // The check the spec-source service used to make over the repository and the event bus (same text), now over the one connection this adapter writes on.
    if (!rigRepo.sharesConnectionWith(db)) throw new Error("SqliteRigRecords: the rig repository must share the adapter's db handle");
    this.podRepo = new SqlitePodRepository(db);
  }

  archiveRig(rigId: RigId): Committed {
    return this.db.transaction((): Committed => {
      const changed = this.rigRepo.archiveRig(rigId);
      if (changed) this.db.prepare("UPDATE seat_credentials SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), revoke_reason = 'archived' WHERE (revoked_at IS NULL OR revoke_reason = 'respawn') AND node_id IN (SELECT id FROM nodes WHERE rig_id = ?)").run(rigId);
      return { changed, event: changed ? appendEventInTransaction(this.db, { type: "rig.archived", rigId }) : null };
    })();
  }

  unarchiveRig(rigId: RigId): UnarchiveCommitted {
    return this.db.transaction((): UnarchiveCommitted => {
      const changed = this.rigRepo.unarchiveRig(rigId);
      return { ok: true, changed, event: changed ? appendEventInTransaction(this.db, { type: "rig.unarchived", rigId }) : null };
    })();
  }

  deleteRig(rigId: RigId): PersistedEvent {
    return this.db.transaction((): PersistedEvent => {
      const event = appendEventInTransaction(this.db, { type: "rig.deleted", rigId });
      this.rigRepo.deleteRig(rigId);
      return event;
    })();
  }

  setSpecSource(rigId: RigId, to: string, audit: SpecSourceAudit): SpecSourceCommitted {
    return this.db.transaction((): SpecSourceCommitted => {
      const from = this.rigRepo.getRigSpecSource(rigId);
      if (from === to) return { from, event: null };
      this.rigRepo.setRigSpecSource(rigId, to);
      return { from, event: appendEventInTransaction(this.db, { type: "rig.spec_source_changed", rigId, from, to, ...audit }) };
    })();
  }

  addEdge(rigId: RigId, edge: EdgeToAdd): EdgeCommitted {
    return this.db.transaction((): EdgeCommitted => {
      const edgeId = this.rigRepo.addEdge(rigId, edge.sourceId, edge.targetId, edge.kind).id;
      const event = appendEventInTransaction(this.db, {
        type: "rig.edge_added", rigId, edgeId, from: edge.from, to: edge.to, kind: edge.kind, reason: edge.reason, operator: edge.operator,
      });
      return { edgeId, event };
    })();
  }

  removeNode(rigId: RigId, nodeId: NodeId, detachedSessionNames: readonly string[]): PersistedEvent[] {
    return this.db.transaction((): PersistedEvent[] => {
      const events: PersistedEvent[] = [];
      for (const sessionName of detachedSessionNames) events.push(appendEventInTransaction(this.db, { type: "session.detached", rigId, nodeId, sessionName }));
      // workspaces-2kk9 U1: the seat's cwd rides on the event; the row is gone once the event is published.
      const cwd = this.rigRepo.getRig(rigId)?.nodes.find((node) => node.id === nodeId)?.cwd;
      events.push(appendEventInTransaction(this.db, { type: "node.removed", rigId, nodeId, ...(cwd ? { cwd } : {}) }));
      this.rigRepo.deleteNode(nodeId);
      events.push(appendEventInTransaction(this.db, {
        type: "topology.roster_recorded", rigId, intendedNodeIds: this.rigRepo.getRig(rigId)?.nodes.map((node) => node.id) ?? [], source: "materialized_topology",
      }));
      return events;
    })();
  }

  deletePod(rigId: RigId, podId: string): PersistedEvent {
    return this.db.transaction((): PersistedEvent => {
      const event = appendEventInTransaction(this.db, { type: "pod.deleted", rigId, podId });
      this.podRepo.deletePod(podId);
      return event;
    })();
  }

  /** TRANSITIONAL (see RigRecords.sharesConnectionWith). */
  sharesConnectionWith(handle: object): boolean {
    return handle === this.db;
  }

  /** TRANSITIONAL (see RigRecords.servesRepository). */
  servesRepository(repo: RigRepository): boolean {
    return repo.sharesConnectionWith(this.db);
  }
}
