// 39r49 L365 — the slice indexer's mission status sidecar reads a mission's authored status through the slices
// context's ONE rule (mission-status.ts readMissionNodeDocumentStatus), the rule the missions route also calls.
//
// The pin: a mission whose node document is SPEC.md (the current name, no README.md) reports SPEC.md's status, and
// SPEC.md wins over README.md. An inline README-only read (mutant M4) reports null for every current-name mission.
// M3 (an inline copy of the same SPEC-then-README rule) is output-equivalent to the shared rule and is not pinned here.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { coreSchema } from "../src/db/migrations/001_core_schema.js";
import { eventsSchema } from "../src/db/migrations/003_events.js";
import { streamItemsSchema } from "../src/db/migrations/023_stream_items.js";
import { queueItemsSchema } from "../src/db/migrations/024_queue_items.js";
import { SqliteQueueItems } from "../src/adapters/sqlite-queue-items.js";
import { SliceIndexer } from "../src/domain/slices/slice-indexer.js";
import { nodeSliceIndexerFiles } from "../src/adapters/node-slice-indexer-files.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";

let base: string;
let db: Database.Database;

function missionsRoot(): string {
  return path.join(base, "missions");
}

function writeMission(name: string, nodeFile: "SPEC.md" | "README.md", text: string): void {
  const dir = path.join(missionsRoot(), name);
  const sliceDir = path.join(dir, "slices", "s1");
  fs.mkdirSync(sliceDir, { recursive: true });
  fs.writeFileSync(path.join(dir, nodeFile), text);
  fs.writeFileSync(path.join(sliceDir, "README.md"), "---\nstatus: active\n---\n# S1\n");
}

function makeIndexer(): SliceIndexer {
  return new SliceIndexer({
    files: nodeSliceIndexerFiles,
    queueItems: new SqliteQueueItems(db),
    slicesRoot: missionsRoot(),
    dogfoodEvidenceRoot: null,
    clock: nodeMonotonicClock,
  });
}

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), "39r49-l365-"));
  fs.mkdirSync(missionsRoot(), { recursive: true });
  db = createDb(":memory:");
  migrate(db, [coreSchema, eventsSchema, streamItemsSchema, queueItemsSchema]);
});

afterEach(() => {
  db.close();
  fs.rmSync(base, { recursive: true, force: true });
});

describe("39r49 L365 mission status sidecar reads through the one slices-context rule", () => {
  it("a SPEC.md-only mission reports SPEC.md's status, and SPEC.md wins over README.md", () => {
    writeMission("spec-only", "SPEC.md", "---\nstatus: complete\n---\n# Spec\n");
    writeMission("both", "SPEC.md", "---\nstatus: complete\n---\n# Spec\n");
    fs.writeFileSync(path.join(missionsRoot(), "both", "README.md"), "---\nstatus: active\n---\n# Readme\n");
    const sidecar = makeIndexer().missionAuthoredStatuses();
    expect(sidecar["spec-only"]).toEqual({ authoredStatus: "complete" });
    expect(sidecar["both"]).toEqual({ authoredStatus: "complete" });
  });

});
