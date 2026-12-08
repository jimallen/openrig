import fs from "node:fs";
import Database from "better-sqlite3";
import type { PreMigrationBackupPort } from "../domain/db-migration-backup.js";

const PRIVATE_BACKUP_DIR_MODE = 0o700;
const PRIVATE_BACKUP_FILE_MODE = 0o600;

function lstatOrNull(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/**
 * SQLite + POSIX filesystem adapter for automatic pre-migration backups (workspaces-vas2).
 * Uses parameterized `VACUUM INTO ?` over the open better-sqlite3 handle (folding WAL into a single
 * self-contained 0600 file inside a 0700 directory, verified via `PRAGMA integrity_check`).
 * Refuses symlinks fail-closed and deletes only verified regular files via `unlinkSync`.
 */
export class SqliteMigrationBackupAdapter implements PreMigrationBackupPort {
  constructor(private readonly db: Database.Database) {}

  ensurePrivateBackupDir(dir: string): void {
    const existing = lstatOrNull(dir);
    if (existing !== null) {
      if (existing.isSymbolicLink()) {
        throw new Error(`Refused pre-migration backup: backup directory ${dir} is a symlink`);
      }
      if (!existing.isDirectory()) {
        throw new Error(`Refused pre-migration backup: backup path ${dir} exists and is not a directory`);
      }
      fs.chmodSync(dir, PRIVATE_BACKUP_DIR_MODE);
      return;
    }
    fs.mkdirSync(dir, { mode: PRIVATE_BACKUP_DIR_MODE });
    const created = fs.lstatSync(dir);
    if (created.isSymbolicLink() || !created.isDirectory()) {
      throw new Error(`Refused pre-migration backup: created backup path ${dir} is not a real directory`);
    }
    fs.chmodSync(dir, PRIVATE_BACKUP_DIR_MODE);
  }

  vacuumIntoAndVerify(destPath: string): { bytes: number } {
    const pre = lstatOrNull(destPath);
    if (pre !== null) {
      throw new Error(`Refused pre-migration backup: destination ${destPath} already exists`);
    }

    let created = false;
    try {
      this.db.prepare("VACUUM INTO ?").run(destPath);
      created = true;
      const st = fs.lstatSync(destPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Pre-migration backup at ${destPath} is not a regular file`);
      }
      fs.chmodSync(destPath, PRIVATE_BACKUP_FILE_MODE);

      const checkDb = new Database(destPath, { readonly: true, fileMustExist: true });
      let integrity: unknown;
      try {
        integrity = checkDb.pragma("integrity_check", { simple: true });
      } finally {
        checkDb.close();
      }
      if (integrity !== "ok") {
        throw new Error(`Pre-migration backup at ${destPath} failed integrity_check: ${String(integrity)}`);
      }
      return { bytes: fs.statSync(destPath).size };
    } catch (err) {
      if (created) {
        try {
          const partial = lstatOrNull(destPath);
          if (partial && !partial.isSymbolicLink() && partial.isFile()) {
            fs.unlinkSync(destPath);
          }
        } catch {
          // Best-effort cleanup of failed backup file; original error is rethrown below.
        }
      }
      throw err;
    }
  }

  listManagedBackups(dir: string): string[] {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name);
  }

  unlinkBackupFile(filePath: string): void {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refused to prune non-regular backup entry: ${filePath}`);
    }
    fs.unlinkSync(filePath);
  }
}
