// workspaces-43k2.21: pins for what a rig archive commits, taken at c14d96c4e before the revocation decision moved into the domain.
// The base battery's one outcome no reaching test observed (evidence/43k2-21/base-battery.out, reach of 115 files):
// - B5: the archive and its credential revocations are one commit. A revocation that cannot be written leaves the rig unarchived and
//   its credentials live; it never yields an archived rig whose seats can still act.
// Over the real stores and migrations, so the same assertions hold before and after the move.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import type { NodeId } from "../src/domain/node-id.js";
import { must } from "./helpers/must.js";

const open: Database.Database[] = [];
afterEach(() => { while (open.length) must(open.pop()).close(); });

function world() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  open.push(db);
  const composed = composeRigRepository(db);
  const rig = composed.repository.createRig("rig-r").id;
  const seat = composed.repository.addNode(rig, mintLogicalId("a")).id;
  const rigRecords = new SqliteRigRecords(db, composed);
  const credential = (node: NodeId) => Number(db.prepare("INSERT INTO seat_credentials (node_id, generation, digest, launch_kind) VALUES (?, 'gen-a', ?, 'launch')")
    .run(node, `digest-${node}`).lastInsertRowid);
  const revocation = (id: number) => db.prepare("SELECT revoked_at AS revokedAt, revoke_reason AS reason FROM seat_credentials WHERE id = ?").get(id) as { revokedAt: string | null; reason: string | null };
  const archivedAt = () => (db.prepare("SELECT archived_at AS at FROM rigs WHERE id = ?").get(rig) as { at: string | null }).at;
  const archiveEvents = () => (db.prepare("SELECT count(*) AS n FROM events WHERE type = 'rig.archived' AND rig_id = ?").get(rig) as { n: number }).n;
  return { db, rig, seat, rigRecords, credential, revocation, archivedAt, archiveEvents };
}

describe("a rig archive commits its credential revocations with it (43k2.21 pins)", () => {
  it("B5: a revocation that cannot be written leaves the rig unarchived, its credential live and no event", () => {
    const w = world();
    const id = w.credential(w.seat);
    w.db.exec("CREATE TRIGGER refuse_revocation BEFORE UPDATE OF revoked_at ON seat_credentials BEGIN SELECT RAISE(ABORT, 'revocation unavailable'); END");

    expect(() => w.rigRecords.archiveRig(w.rig)).toThrow("revocation unavailable");

    expect(w.archivedAt()).toBeNull();
    expect(w.revocation(id)).toEqual({ revokedAt: null, reason: null });
    expect(w.archiveEvents()).toBe(0);
    w.db.exec("DROP TRIGGER refuse_revocation");
    expect(w.rigRecords.archiveRig(w.rig)).toMatchObject({ changed: true, event: { type: "rig.archived" } });
    expect(w.revocation(id).reason).toBe("archived");
  });
});
