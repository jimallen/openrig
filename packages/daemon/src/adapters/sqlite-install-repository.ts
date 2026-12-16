import type Database from "better-sqlite3";
import { ulid } from "ulid";
import { timeTextOf } from "../domain/time-values.js";
import type { Install, InstallSummary, JournalEntry, InstallRepository } from "../domain/install-repository.js";
import { PackageInstallService, type PackageInstallServiceDeps } from "../domain/bundle/package-install-service.js";
import { bindSqliteConnection, sqliteConnectionOf, sqliteDbFor } from "./sqlite-connection-identity.js";
import { safeSqliteInteger } from "./sqlite-safe-integer.js";

interface InstallRow {
  id: string;
  package_id: string;
  target_root: string;
  scope: string;
  status: string;
  risk_tier: string | null;
  created_at: string;
  applied_at: string | null;
  rolled_back_at: string | null;
}

interface JournalRow {
  id: string;
  install_id: string;
  seq: number;
  action: string;
  export_type: string;
  classification: string;
  target_path: string;
  backup_path: string | null;
  before_hash: string | null;
  after_hash: string | null;
  status: string;
  created_at: string;
}

export class SqliteInstallRepository implements InstallRepository {
  readonly db: Database.Database;

  constructor(db: Database.Database) {
    this.db = db;
    bindSqliteConnection(this, db);
  }

  createInstall(packageId: string, targetRoot: string, scope: string, bootstrapId?: string): Install {
    const id = ulid();
    if (bootstrapId) {
      this.db
        .prepare("INSERT INTO package_installs (id, package_id, target_root, scope, bootstrap_id) VALUES (?, ?, ?, ?, ?)")
        .run(id, packageId, targetRoot, scope, bootstrapId);
    } else {
      this.db
        .prepare("INSERT INTO package_installs (id, package_id, target_root, scope) VALUES (?, ?, ?, ?)")
        .run(id, packageId, targetRoot, scope);
    }
    const install = this.getInstall(id);
    if (!install) throw new Error(`Package install missing after insert: ${id}`);
    return install;
  }

  updateInstallStatus(installId: string, status: string): void {
    const timestampCol = status === "applied" ? "applied_at" : status === "rolled_back" ? "rolled_back_at" : null;
    if (timestampCol) {
      this.db
        .prepare(`UPDATE package_installs SET status = ?, ${timestampCol} = datetime('now') WHERE id = ?`)
        .run(status, installId);
    } else {
      this.db
        .prepare("UPDATE package_installs SET status = ? WHERE id = ?")
        .run(status, installId);
    }
  }

  getInstall(installId: string): Install | null {
    const row = this.db
      .prepare("SELECT * FROM package_installs WHERE id = ?")
      .get(installId) as InstallRow | undefined;
    return row ? this.rowToInstall(row) : null;
  }

  listInstallSummaries(packageId: string): InstallSummary[] {
    const rows = this.db
      .prepare(`
        SELECT pi.*,
          (SELECT COUNT(*) FROM install_journal ij WHERE ij.install_id = pi.id AND ij.action != 'rollback') AS applied_count
        FROM package_installs pi
        WHERE pi.package_id = ?
        ORDER BY pi.created_at DESC, pi.rowid DESC
      `)
      .all(packageId) as (InstallRow & { applied_count: number })[];
    return rows.map((r) => ({
      ...this.rowToInstall(r),
      appliedCount: r.applied_count,
      deferredCount: null,
    }));
  }

  listInstalls(packageId?: string): Install[] {
    if (packageId) {
      const rows = this.db
        .prepare("SELECT * FROM package_installs WHERE package_id = ? ORDER BY created_at")
        .all(packageId) as InstallRow[];
      return rows.map((r) => this.rowToInstall(r));
    }
    const rows = this.db
      .prepare("SELECT * FROM package_installs ORDER BY created_at")
      .all() as InstallRow[];
    return rows.map((r) => this.rowToInstall(r));
  }

  createJournalEntry(opts: {
    installId: string;
    action: string;
    exportType: string;
    classification: string;
    targetPath: string;
    backupPath?: string;
    beforeHash?: string;
    afterHash?: string;
    status?: string;
  }): JournalEntry {
    const id = ulid();
    // Compute next seq for this install
    const maxSeq = this.db
      .prepare("SELECT MAX(seq) as max_seq FROM install_journal WHERE install_id = ?")
      .get(opts.installId) as { max_seq: number | null };
    const seq = safeSqliteInteger(safeSqliteInteger(maxSeq.max_seq ?? 0, "install_journal.seq") + 1, "install_journal.seq");

    this.db
      .prepare(
        "INSERT INTO install_journal (id, install_id, seq, action, export_type, classification, target_path, backup_path, before_hash, after_hash, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        id, opts.installId, seq, opts.action, opts.exportType, opts.classification,
        opts.targetPath, opts.backupPath ?? null, opts.beforeHash ?? null,
        opts.afterHash ?? null, opts.status ?? "applied"
      );

    const entry = this.getJournalEntry(id);
    if (!entry) throw new Error(`Install journal entry missing after insert: ${id}`);
    return entry;
  }

  getJournalEntries(installId: string): JournalEntry[] {
    const rows = this.db
      .prepare("SELECT * FROM install_journal WHERE install_id = ? ORDER BY seq ASC")
      .all(installId) as JournalRow[];
    return rows.map((r) => this.rowToJournalEntry(r));
  }

  private getJournalEntry(id: string): JournalEntry | null {
    const row = this.db
      .prepare("SELECT * FROM install_journal WHERE id = ?")
      .get(id) as JournalRow | undefined;
    return row ? this.rowToJournalEntry(row) : null;
  }

  private rowToInstall(row: InstallRow): Install {
    return {
      id: row.id,
      packageId: row.package_id,
      targetRoot: row.target_root,
      scope: row.scope,
      status: row.status,
      riskTier: row.risk_tier,
      createdAt: timeTextOf(row.created_at),
      appliedAt: row.applied_at === null ? null : timeTextOf(row.applied_at),
      rolledBackAt: row.rolled_back_at === null ? null : timeTextOf(row.rolled_back_at),
    };
  }

  private rowToJournalEntry(row: JournalRow): JournalEntry {
    return {
      id: row.id,
      installId: row.install_id,
      seq: safeSqliteInteger(row.seq, "install_journal.seq"),
      action: row.action,
      exportType: row.export_type,
      classification: row.classification,
      targetPath: row.target_path,
      backupPath: row.backup_path,
      beforeHash: row.before_hash,
      afterHash: row.after_hash,
      status: row.status,
      createdAt: timeTextOf(row.created_at),
    };
  }
}

/** Adapter-composed PackageInstallService carrying its connection-identity check at the edge (workspaces-pocg.9.61). */
export type ComposedPackageInstallService = PackageInstallService & {
  sharesConnectionWith(handle: unknown): boolean;
};

/** Composes PackageInstallService over one SQLite connection so the domain constructor holds no handle check. */
export function composePackageInstallService(deps: PackageInstallServiceDeps): ComposedPackageInstallService {
  if (!sqliteConnectionOf(deps.installRepo).isConnectionSharedBy(sqliteConnectionOf(deps.packageRepo))) {
    throw new Error("PackageInstallService: installRepo must share the same db handle");
  }
  const installDb = sqliteDbFor(deps.installRepo);
  return Object.assign(new PackageInstallService(deps), {
    sharesConnectionWith(handle: unknown): boolean {
      return installDb !== undefined && handle === installDb;
    },
  });
}
