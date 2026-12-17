import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteSliceIndexes } from "../src/adapters/sqlite-slice-indexes.js";
import { computeContextHealthSummary } from "../src/domain/steering/health-summary.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { storedTimeOf } from "../src/domain/time-values.js";

describe("pocg.9.24 review fixes", () => {
  it("the SQLite project index excludes a distinct slice from another mission", () => {
    const root = mkdtempSync(join(tmpdir(), "pocg924-mission-"));
    const db = createDb(":memory:");
    migrate(db, ALL_MIGRATIONS);
    try {
      const fixtures: [string, string][] = [["release-a", "01-foreign"], ["release-b", "02-selected"]];
      for (const [mission, slice] of fixtures) {
        const dir = join(root, mission, "slices", slice);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "SPEC.md"), `---\nid: ${slice}\nstatus: active\n---\n# Slice\n`);
      }
      const index = new SqliteSliceIndexes(db).forProject({ slicesRoot: root, projectId: "p1", missionId: "release-b" });
      expect(index.get("01-foreign")).toBeNull();
      expect(index.get("02-selected")?.missionId).toBe("release-b");
    } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
  });

  it("does not treat an offset spelling as a readable stored instant", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    try {
      const summary = computeContextHealthSummary({ clock: systemClock, samples: { allCurrent: () => [
        { usedPercentage: 50, sampledAt: storedTimeOf("2025-12-31T21:58:00-02:00") },
      ] } });
      expect(summary.byFreshness).toEqual({ fresh: 0, stale: 0, none: 1 });
    } finally { vi.useRealTimers(); }
  });
});
