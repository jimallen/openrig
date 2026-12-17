// workspaces-yn3o.3: the adapter mints the services record's and the summary row's times as StoredTime (storedTimeOf) and the
// node's as TimeText. A damaged text still reads, with a null instant and its text intact.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { storedTimeOf } from "../src/domain/time-values.js";
import { must } from "./helpers/must.js";

describe("the adapter reads the six times into their types (workspaces-yn3o.3)", () => {
  let db: Database.Database;
  let repo: RigRepository;
  beforeEach(() => { db = createFullTestDb(); repo = new RigRepository(new SqliteRigRepositoryRecords(db)); });
  afterEach(() => { db.close(); });

  it("a services record's createdAt and updatedAt are StoredTime of the stored text, damaged or not", () => {
    const rig = repo.createRig("svc-rig");
    repo.setServicesRecord(rig.id, { kind: "compose", specJson: "{}", rigRoot: "/r", composeFile: "c.yaml", projectName: "p" });
    db.prepare("UPDATE rig_services SET created_at = ?, updated_at = ? WHERE rig_id = ?").run("2026-01-02 03:04:05", "garbage", rig.id);
    const record = must(repo.getServicesRecord(rig.id));
    expect(record.createdAt).toEqual(storedTimeOf("2026-01-02 03:04:05"));
    expect(record.createdAt.at).toBe("2026-01-02T03:04:05.000Z");
    expect(record.updatedAt).toEqual({ at: null, text: "garbage" });
  });

  it("a summary row's times are StoredTime when present and null when absent", () => {
    const kept = repo.createRig("kept");
    const archived = repo.createRig("archived");
    db.prepare("INSERT INTO snapshots (id, rig_id, kind, data, created_at) VALUES ('s1', ?, 'manual', '{}', '2026-03-04T05:06:07.000Z')").run(archived.id);
    db.prepare("UPDATE rigs SET archived_at = 'garbage' WHERE id = ?").run(archived.id);
    const rows = repo.getRigSummaries({ includeArchived: true });
    const a = must(rows.find((r) => r.id === archived.id));
    expect(a.latestSnapshotAt).toEqual({ at: "2026-03-04T05:06:07.000Z", text: "2026-03-04T05:06:07.000Z" });
    expect(a.archivedAt).toEqual({ at: null, text: "garbage" });
    const k = must(rows.find((r) => r.id === kept.id));
    expect(k.latestSnapshotAt).toBeNull();
    expect(k.archivedAt).toBeNull();
  });
});
