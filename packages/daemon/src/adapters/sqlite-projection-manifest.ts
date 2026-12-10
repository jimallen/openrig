import type Database from "better-sqlite3";
import { storedTimeOf, type TimeText } from "../domain/time-values.js";
import type { ProjectionManifest, ProjectionManifestEntry } from "../domain/projection-manifest-store.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";

interface Row {
  target_path: string;
  last_hash: string;
  written_at: string;
  source_spec: string | null;
  category: string | null;
}

export class SqliteProjectionManifest implements ProjectionManifest {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  record(entry: {
    targetPath: string;
    lastHash: string;
    writtenAt: TimeText;
    sourceSpec?: string | null;
    category?: string | null;
  }): void {
    this.db
      .prepare(
        `INSERT INTO projection_manifest (target_path, last_hash, written_at, source_spec, category)
           VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(target_path) DO UPDATE SET
           last_hash = excluded.last_hash,
           written_at = excluded.written_at,
           source_spec = excluded.source_spec,
           category = excluded.category`,
      )
      .run(entry.targetPath, entry.lastHash, entry.writtenAt, entry.sourceSpec ?? null, entry.category ?? null);
  }

  get(targetPath: string): ProjectionManifestEntry | null {
    const row = this.db
      .prepare(`SELECT target_path, last_hash, written_at, source_spec, category FROM projection_manifest WHERE target_path = ?`)
      .get(targetPath) as Row | undefined;
    if (!row) return null;
    return {
      targetPath: row.target_path,
      lastHash: row.last_hash,
      writtenAt: storedTimeOf(row.written_at),
      sourceSpec: row.source_spec ?? null,
      category: row.category ?? null,
    };
  }

  /** Drop the record for a target OpenRig removed (or that is gone). */
  forget(targetPath: string): void {
    this.db.prepare(`DELETE FROM projection_manifest WHERE target_path = ?`).run(targetPath);
  }

  /** Convenience for the discrimination rule: the last-written hash, or null. */
  lastHash(targetPath: string): string | null {
    return this.get(targetPath)?.lastHash ?? null;
  }

  /**
   * atom-4b — a BOOT-time whole-table readability probe, DISTINCT from a per-lookup throw. When the
   * projection_manifest is unreadable (missing / migration-failed / corrupt), EVERY `lastHash` lookup
   * throws → `classifyResourceProjection` returns `operator_conflict` for EVERY divergent projection →
   * a SILENT protect-ALL degrade in which no projection ever applies. That systemic case is a safe
   * degrade (no data loss) but must be VISIBLE: boot calls this probe to warn loudly, so an operator
   * knows projections are held rather than silently discovering none apply. Cheap + NEVER throws.
   */
  isReadable(): boolean {
    try {
      this.db.prepare(`SELECT target_path FROM projection_manifest LIMIT 1`).get();
      return true;
    } catch {
      return false;
    }
  }
}
