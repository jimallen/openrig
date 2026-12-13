// workspaces-ldf4.1 (migration 149): additive TargetNode provenance columns on queue_items.
// Threat line: Missing or non-defaulted destination_node_id/destination_node_recorded columns on queue_items
// either crash legacy DB upgrades or misclassify pre-migration rows as noLocalNode instead of unrecorded.
import { copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { mkTemp } from "./helpers/temp-roots.js";
import { createFullTestDb } from "./helpers/test-app.js";

const MIGRATION_NAME = "149_queue_items_destination_node.sql";

interface TableInfoRow {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readTableInfo(db: ReturnType<typeof createDb>, table: string): TableInfoRow[] {
  const raw = db.pragma(`table_info(${table})`);
  if (!Array.isArray(raw)) throw new Error(`PRAGMA table_info(${table}) did not return an array`);
  return raw.map((entry) => {
    if (!isRecord(entry) || typeof entry["name"] !== "string" || typeof entry["type"] !== "string" || typeof entry["notnull"] !== "number") {
      throw new Error(`Unexpected PRAGMA table_info row: ${JSON.stringify(entry)}`);
    }
    if (entry["dflt_value"] !== null && typeof entry["dflt_value"] !== "string" && typeof entry["dflt_value"] !== "number") {
      throw new Error(`Unexpected dflt_value in PRAGMA table_info row: ${JSON.stringify(entry)}`);
    }
    const dflt = entry["dflt_value"] === null ? null : String(entry["dflt_value"]);
    return { name: entry["name"], type: entry["type"], notnull: entry["notnull"], dflt_value: dflt };
  });
}

function readRow(db: ReturnType<typeof createDb>, qitemId: string): Record<string, unknown> {
  const row = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(qitemId);
  if (!isRecord(row)) throw new Error(`Expected queue_items row for ${qitemId}`);
  return row;
}

const openDbs: Array<ReturnType<typeof createDb>> = [];
function trackDb(path?: string): ReturnType<typeof createDb> {
  const db = createDb(path);
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    if (db?.open) db.close();
  }
});

describe("workspaces-ldf4.1: migration 149_queue_items_destination_node (threat: missing or non-defaulted destination_node_id/destination_node_recorded columns on queue_items either crash legacy DB upgrades or misclassify pre-migration rows as noLocalNode instead of unrecorded)", () => {
  it("registers 149_queue_items_destination_node.sql in ALL_MIGRATIONS and adds both columns with NOT NULL DEFAULT 0 on destination_node_recorded", () => {
    expect(ALL_MIGRATIONS.some((m) => m.name === MIGRATION_NAME)).toBe(true);

    const db = trackDb();
    migrate(db, ALL_MIGRATIONS);

    const cols = readTableInfo(db, "queue_items");
    const nodeIdCol = cols.find((c) => c.name === "destination_node_id");
    const recordedCol = cols.find((c) => c.name === "destination_node_recorded");

    expect(nodeIdCol).toEqual({
      name: "destination_node_id",
      type: "TEXT",
      notnull: 0,
      dflt_value: null,
    });
    expect(recordedCol).toEqual({
      name: "destination_node_recorded",
      type: "INTEGER",
      notnull: 1,
      dflt_value: "0",
    });

    // Core queue schema must also include migration 149 in createFullTestDb() (not excluded).
    const fullTestDb = createFullTestDb();
    openDbs.push(fullTestDb);
    const fullCols = readTableInfo(fullTestDb, "queue_items");
    expect(fullCols.some((c) => c.name === "destination_node_id")).toBe(true);
    expect(fullCols.some((c) => c.name === "destination_node_recorded" && c.notnull === 1 && c.dflt_value === "0")).toBe(true);
  });

  it("upgrades a pre-149 database (including a file-backed copy) preserving existing rows as unrecorded (NULL, 0)", () => {
    const pre149 = ALL_MIGRATIONS.filter((m) => m.name !== MIGRATION_NAME);
    const dir = mkTemp(join(tmpdir(), "ldf4-migration-149-"));
    const originalPath = join(dir, "pre149.db");
    const copyPath = join(dir, "upgraded.db");

    const legacy = trackDb(originalPath);
    migrate(legacy, pre149);
    legacy.prepare(
      `INSERT INTO queue_items(
        qitem_id, ts_created, ts_updated, source_session, destination_session, state, priority, body
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "qitem-legacy-001",
      "2026-12-08T00:00:00.000Z",
      "2026-12-08T00:00:00.000Z",
      "exec-cos@openrig",
      "build-impl@openrig",
      "pending",
      "routine",
      "pre-migration payload",
    );
    const before = readRow(legacy, "qitem-legacy-001");
    expect("destination_node_id" in before).toBe(false);
    expect("destination_node_recorded" in before).toBe(false);
    legacy.pragma("wal_checkpoint(TRUNCATE)");
    legacy.close();

    copyFileSync(originalPath, copyPath);
    const upgraded = trackDb(copyPath);
    migrate(upgraded, ALL_MIGRATIONS);

    const after = readRow(upgraded, "qitem-legacy-001");
    expect(after).toEqual({
      ...before,
      destination_node_id: null,
      destination_node_recorded: 0,
    });
    expect(upgraded.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
  });

  it("supports inserting recorded node (nodeId, 1), recorded noLocalNode (NULL, 1), rejects NULL recorded, and is idempotent on re-run", () => {
    const db = trackDb();
    migrate(db, ALL_MIGRATIONS);

    const insertRecorded = db.prepare(
      `INSERT INTO queue_items(
        qitem_id, ts_created, ts_updated, source_session, destination_session, state, body,
        destination_node_id, destination_node_recorded
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    // targetNode.node(<NodeId>)
    insertRecorded.run(
      "qitem-node-001",
      "2026-12-08T09:00:00.000Z",
      "2026-12-08T09:00:00.000Z",
      "exec-cos@openrig",
      "build-impl@openrig",
      "pending",
      "addressed to local node",
      "node-abc-123",
      1,
    );

    // targetNode.noLocalNode()
    insertRecorded.run(
      "qitem-nolocal-001",
      "2026-12-08T09:01:00.000Z",
      "2026-12-08T09:01:00.000Z",
      "exec-cos@openrig",
      "human@kernel",
      "pending",
      "addressed to external/human seat",
      null,
      1,
    );

    // Omitting both defaults to unrecorded (NULL, 0)
    db.prepare(
      `INSERT INTO queue_items(
        qitem_id, ts_created, ts_updated, source_session, destination_session, state, body
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "qitem-default-001",
      "2026-12-08T09:02:00.000Z",
      "2026-12-08T09:02:00.000Z",
      "exec-cos@openrig",
      "build-impl@openrig",
      "pending",
      "default columns",
    );

    // NOT NULL constraint on destination_node_recorded must reject NULL
    expect(() =>
      insertRecorded.run(
        "qitem-bad-null",
        "2026-12-08T09:03:00.000Z",
        "2026-12-08T09:03:00.000Z",
        "exec-cos@openrig",
        "build-impl@openrig",
        "pending",
        "null recorded must fail",
        null,
        null,
      ),
    ).toThrow(/NOT NULL constraint failed: queue_items\.destination_node_recorded/);

    // Re-running migrate(db, ALL_MIGRATIONS) is idempotent and leaves all rows intact.
    migrate(db, ALL_MIGRATIONS);

    const nodeRow = readRow(db, "qitem-node-001");
    expect(nodeRow["destination_node_id"]).toBe("node-abc-123");
    expect(nodeRow["destination_node_recorded"]).toBe(1);

    const noLocalRow = readRow(db, "qitem-nolocal-001");
    expect(noLocalRow["destination_node_id"]).toBeNull();
    expect(noLocalRow["destination_node_recorded"]).toBe(1);

    const defaultRow = readRow(db, "qitem-default-001");
    expect(defaultRow["destination_node_id"]).toBeNull();
    expect(defaultRow["destination_node_recorded"]).toBe(0);

    expect(db.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
  });
});
