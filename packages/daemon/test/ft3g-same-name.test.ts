import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { nodeSliceIndexerFiles } from "../src/adapters/node-slice-indexer-files.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";

describe("same-named slices in different missions", () => {
  it("selects each mission's own slice even when their directory names match", () => {
    const root = mkdtempSync(join(tmpdir(), "ft3g-missions-"));
    const db = createDb(":memory:");
    migrate(db, ALL_MIGRATIONS);
    try {
      for (const mission of ["release-a", "release-b"]) {
        const dir = join(root, mission, "slices", "01-shared");
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "SPEC.md"), `---\nid: ${mission}\nstatus: active\n---\n# ${mission}\n`);
      }
      for (const mission of ["release-a", "release-b"]) {
        const index = new SliceIndexer({ files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(db), slicesRoot: root, dogfoodEvidenceRoot: null, projectId: "p1", missionId: mission, clock: nodeMonotonicClock });
        expect(index.list().map(entry => ({ name: entry.name, missionId: entry.missionId }))).toEqual([{ name: "01-shared", missionId: mission }]);
        expect(index.get("01-shared")).toMatchObject({ name: "01-shared", missionId: mission, slicePath: join(root, mission, "slices", "01-shared") });
      }
    } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
  });
});
