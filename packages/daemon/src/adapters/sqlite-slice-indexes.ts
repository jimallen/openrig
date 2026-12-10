import type Database from "better-sqlite3";
import { nodeSliceIndexerFiles } from "./node-slice-indexer-files.js";
import { SqliteQueueItems } from "./sqlite-queue-items.js";
import { SliceIndexer } from "../domain/slices/slice-indexer.js";
import type { SliceIndexes } from "../domain/slices/slice-indexes.js";
import type { QueueItems } from "../domain/queue-items.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

export class SqliteSliceIndexes implements SliceIndexes {
  private readonly db: Database.Database;
  constructor(
    db: Database.Database,
    collaborators?: { queueItems: QueueItems },
  ) {
    this.db = db;
    if (collaborators && !sqliteConnectionOf(collaborators.queueItems).sharesConnectionWith(db)) {
      throw new Error("SliceIndexer: Queue items must use the same database connection as db");
    }
  }

  forProject(scope: { slicesRoot: string; projectId: string; missionId: string }): SliceIndexer {
    return new SliceIndexer({ ...scope, files: nodeSliceIndexerFiles, queueItems: new SqliteQueueItems(this.db), dogfoodEvidenceRoot: null, indexes: this });
  }
}
