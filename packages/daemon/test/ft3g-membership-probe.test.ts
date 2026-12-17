import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { nodeSliceIndexerFiles } from "../src/adapters/node-slice-indexer-files.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";

for (const typed of [true, false]) {
  it(`scopes ${typed ? "typed" : "fallback"} membership while retaining untagged rows`, () => {
    const root = mkdtempSync(join(tmpdir(), "ft3g-membership-"));
    const db = createDb(":memory:");
    migrate(db, ALL_MIGRATIONS);
    try {
      for (const mission of ["release-a", "release-b"]) {
        const dir = join(root, mission, "slices", "01-shared");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "SPEC.md"), `---\nid: ${mission}\nstatus: active\n---\n# ${mission}\n`);
      }
      // "both" carries both mission tags (workspaces-ft3g N1): it is listed under each of those missions, as gather lists it.
      for (const mission of ["release-a", "release-b", "both", null]) {
        const missionTags = mission === "both" ? ["mission:release-a", "mission:release-b"] : mission ? [`mission:${mission}`] : [];
        const tags = ["project:p1", ...missionTags, ...(typed ? ["slice:01-shared"] : [])];
        db.prepare("INSERT INTO queue_items(qitem_id,ts_created,ts_updated,source_session,destination_session,state,priority,tier,tags,body) VALUES(?,?,?,?,?,'in-progress','normal','light',?,?)")
          .run(`qitem-${mission ?? "untagged"}`, "2026-01-01T00:00:00Z", "2026-01-01T00:00:00Z", "a@test", "b@test", JSON.stringify(tags), typed ? "work" : "work on 01-shared");
      }
      for (const mission of ["release-a", "release-b"]) {
        const index = new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot: root, dogfoodEvidenceRoot: null, projectId: "p1", missionId: mission, clock: nodeMonotonicClock });
        expect(index.get("01-shared")?.qitemIds.sort()).toEqual([`qitem-${mission}`, "qitem-both", "qitem-untagged"].sort());
      }
      const unscoped = new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot: root, dogfoodEvidenceRoot: null, projectId: "p1", clock: nodeMonotonicClock });
      for (const mission of ["release-a", "release-b"]) {
        expect(unscoped.get("01-shared", mission)?.qitemIds.sort()).toEqual([`qitem-${mission}`, "qitem-both", "qitem-untagged"].sort());
      }
      expect(unscoped.list().filter((slice) => slice.name === "01-shared").map((slice) => slice.missionId).sort()).toEqual(["release-a", "release-b"]);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
}
