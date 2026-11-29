import { afterEach, beforeEach, expect, it } from "vitest";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";

let db: ReturnType<typeof createDb>;
beforeEach(() => { db = createDb(); });
afterEach(() => db.close());

it("uses a plain creation-time index to find the text window for bounded queue reads", () => {
  migrate(db, ALL_MIGRATIONS);
  const plan = db.prepare("EXPLAIN QUERY PLAN SELECT ts_created FROM queue_items ORDER BY ts_created DESC LIMIT 100").all() as Array<{ detail: string }>;
  expect(plan.map((row) => row.detail).join(" ")).toContain("idx_queue_items_ts_created");
  expect(plan.map((row) => row.detail).join(" ")).not.toContain("USE TEMP B-TREE");
  const index = db.prepare("PRAGMA index_info('idx_queue_items_ts_created')").all() as Array<{ name: string }>;
  expect(index.map((column) => column.name)).toEqual(["ts_created"]);
});

it("adds the index to a copied private database without changing stored rows", () => {
  const dir = mkdtempSync(join(tmpdir(), "queue-created-index-"));
  try {
    const originalPath = join(dir, "private.db"), copyPath = join(dir, "copy.db");
    const original = createDb(originalPath);
    migrate(original, ALL_MIGRATIONS.filter((migration) => migration.name !== "136_queue_items_created_index.sql"));
    original.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,body) VALUES ('q','2026-01-01 12:00:00','2026-01-01 12:00:00','s@r','d@r','pending','test')").run();
    const before = original.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all();
    original.pragma("wal_checkpoint(TRUNCATE)");
    original.close();
    copyFileSync(originalPath, copyPath);
    const copy = createDb(copyPath);
    try {
      copy.exec("CREATE INDEX idx_queue_items_ts_created ON queue_items(ts_created)");
      migrate(copy, ALL_MIGRATIONS);
      migrate(copy, ALL_MIGRATIONS);
      expect(copy.prepare("SELECT * FROM queue_items ORDER BY qitem_id").all()).toEqual(before);
      expect(copy.pragma("integrity_check")).toEqual([{ integrity_check: "ok" }]);
      expect((copy.pragma("index_info('idx_queue_items_ts_created')") as Array<{ name: string }>).map((row) => row.name)).toEqual(["ts_created"]);
    } finally { copy.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
