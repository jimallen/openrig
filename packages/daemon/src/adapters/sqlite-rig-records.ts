// The SQLite adapter of RigRecords (workspaces-pocg.9 U12a-1a). It owns the transaction: the record's change and the event are written
// on one connection, the event through appendEventInTransaction (U7 rule A). The rig repository stays the writer of the rows.
import type Database from "better-sqlite3";
import type { RigId } from "../domain/rig-id.js";
import type { RigRepository } from "../domain/rig-repository.js";
import type { Committed, RigRecords, SpecSourceAudit, SpecSourceCommitted, UnarchiveCommitted } from "../domain/rig-records.js";
import type { PersistedEvent } from "../domain/types.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";

export class SqliteRigRecords implements RigRecords {
  constructor(private readonly db: Database.Database, private readonly rigRepo: RigRepository) {
    // The check the spec-source service used to make over the repository and the event bus (same text), now over the one connection this adapter writes on.
    if (rigRepo.db !== db) throw new Error("SqliteRigRecords: the rig repository must share the adapter's db handle");
  }

  archiveRig(rigId: RigId): Committed {
    return this.db.transaction((): Committed => {
      const changed = this.rigRepo.archiveRig(rigId);
      return { changed, event: changed ? appendEventInTransaction(this.db, { type: "rig.archived", rigId }) : null };
    })();
  }

  unarchiveRig(rigId: RigId): UnarchiveCommitted {
    return this.db.transaction((): UnarchiveCommitted => {
      const restored = this.rigRepo.unarchiveRigUnlessPdaConflict(rigId);
      if (!restored.ok) return { ok: false, conflicts: restored.conflicts };
      return { ok: true, changed: restored.changed, event: restored.changed ? appendEventInTransaction(this.db, { type: "rig.unarchived", rigId }) : null };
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

  /** TRANSITIONAL (see RigRecords.sharesConnectionWith). */
  sharesConnectionWith(handle: object): boolean {
    return handle === this.db;
  }
}
