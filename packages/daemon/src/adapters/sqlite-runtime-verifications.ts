import type Database from "better-sqlite3";
import type { RuntimeVerification } from "../domain/bootstrap-types.js";
import type { RuntimeVerifications } from "../domain/runtime-verifications.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

/** SQLite persistence for the runtime verification aggregate. */
export class SqliteRuntimeVerifications implements RuntimeVerifications {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  record(v: RuntimeVerification): string {
    return this.db.transaction(() => {
      const existing = this.db.prepare("SELECT id FROM runtime_verifications WHERE runtime = ?")
        .get(v.runtime) as { id: string } | undefined;
      if (existing) {
        this.db.prepare(
          "UPDATE runtime_verifications SET version = ?, capabilities_json = ?, verified_at = ?, status = ?, error = ? WHERE runtime = ?",
        ).run(v.version, v.capabilitiesJson, v.verifiedAt, v.status, v.error, v.runtime);
        return existing.id;
      }
      this.db.prepare(
        "INSERT INTO runtime_verifications (id, runtime, version, capabilities_json, verified_at, status, error) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run(v.id, v.runtime, v.version, v.capabilitiesJson, v.verifiedAt, v.status, v.error);
      return v.id;
    })();
  }

  latestVersion(runtime: string): string | null {
    const row = this.db.prepare(
      "SELECT version FROM runtime_verifications WHERE runtime = ? ORDER BY verified_at DESC LIMIT 1",
    ).get(runtime) as { version: string | null } | undefined;
    return row?.version ?? null;
  }
}
