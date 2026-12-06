import type Database from "better-sqlite3";
import { nodeSliceIndexerFiles } from "./node-slice-indexer-files.js";
import { SqliteQueueItems } from "./sqlite-queue-items.js";
import { SliceIndexer } from "../domain/slices/slice-indexer.js";
import type { SliceIndexes } from "../domain/slices/slice-indexes.js";

export class SqliteSliceIndexes implements SliceIndexes {
  constructor(private readonly db: Database.Database) {}

  forProject(scope: { slicesRoot: string; projectId: string; missionId: string }): SliceIndexer {
    return new SliceIndexer({ ...scope, files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(this.db), dogfoodEvidenceRoot: null, indexes: this });
  }
}
