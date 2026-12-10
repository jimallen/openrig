// workspaces-d3a7: SQLite persistence adapter implementing SchemaVersionReader over schema_migrations.
import type Database from "better-sqlite3";
import {
  createAppliedSchemaVersion,
  type AppliedSchemaVersion,
  type SchemaVersionReader,
} from "../domain/schema-version.js";

export class SqliteSchemaVersionReader implements SchemaVersionReader {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  readAppliedSchema(): AppliedSchemaVersion {
    const table = this.db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      .get();
    if (table === undefined) {
      return createAppliedSchemaVersion(null, 0);
    }

    const row: unknown = this.db
      .prepare("SELECT COUNT(*) AS appliedCount, MAX(name) AS latestName FROM schema_migrations")
      .get();
    if (typeof row !== "object" || row === null || !("appliedCount" in row) || !("latestName" in row)) {
      throw new Error("SqliteSchemaVersionReader: unexpected schema_migrations summary row");
    }
    const { appliedCount, latestName } = row;
    if (typeof appliedCount !== "number" || (latestName !== null && typeof latestName !== "string")) {
      throw new Error("SqliteSchemaVersionReader: invalid schema_migrations summary column types");
    }
    return createAppliedSchemaVersion(latestName, appliedCount);
  }
}
