import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import {
  isManagedPreMigrationBackupFile,
  type ManagedBackupEntry,
  type PreMigrationBackupPort,
} from "../domain/db-migration-backup.js";

const PRIVATE_BACKUP_DIR_MODE = 0o700;
const PRIVATE_BACKUP_FILE_MODE = 0o600;
const PRIVATE_BACKUP_UMASK = 0o077;
const SQLITE_HEADER = Buffer.from("SQLite format 3\0", "ascii");

function lstatOrNull(targetPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

function unlinkRegularIfPresent(targetPath: string): void {
  const st = lstatOrNull(targetPath);
  if (st && !st.isSymbolicLink() && st.isFile()) {
    fs.unlinkSync(targetPath);
  }
}

function hasValidSqliteHeader(filePath: string): boolean {
  const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
  let fd: number | undefined;
  try {
    fd = fs.openSync(filePath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size < SQLITE_HEADER.length) return false;
    const buf = Buffer.alloc(SQLITE_HEADER.length);
    const read = fs.readSync(fd, buf, 0, SQLITE_HEADER.length, 0);
    return read === SQLITE_HEADER.length && buf.equals(SQLITE_HEADER);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
  }
}

/**
 * Verify a candidate pre-migration SQLite backup file:
 * - regular non-symlink file with size > 0 and valid SQLite 3 header (refuses 0-byte empty files)
 * - passes `PRAGMA integrity_check === "ok"`
 * - non-empty schema with `schema_migrations` table containing at least 1 applied migration row
 */
export function verifyPreMigrationBackupFile(filePath: string): { bytes: number } {
  const st = fs.lstatSync(filePath);
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Pre-migration backup at ${filePath} is not a regular file`);
  }
  if (st.size <= 0) {
    throw new Error(`Pre-migration backup at ${filePath} is empty (0 bytes)`);
  }
  if (!hasValidSqliteHeader(filePath)) {
    throw new Error(`Pre-migration backup at ${filePath} does not have a valid SQLite header`);
  }

  const checkDb = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    const integrity: unknown = checkDb.pragma("integrity_check", { simple: true });
    if (integrity !== "ok") {
      throw new Error(`Pre-migration backup at ${filePath} failed integrity_check: ${String(integrity)}`);
    }
    const tableRow = checkDb
      .prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .get() as { cnt: number };
    if (tableRow.cnt <= 0) {
      throw new Error(`Pre-migration backup at ${filePath} has an empty schema (0 tables)`);
    }
    const migrationsTable = checkDb
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      .get();
    if (!migrationsTable) {
      throw new Error(`Pre-migration backup at ${filePath} is missing schema_migrations table`);
    }
    const migrationsRow = checkDb
      .prepare("SELECT COUNT(*) AS cnt FROM schema_migrations")
      .get() as { cnt: number };
    if (migrationsRow.cnt <= 0) {
      throw new Error(`Pre-migration backup at ${filePath} has 0 recorded rows in schema_migrations`);
    }
  } finally {
    checkDb.close();
  }
  return { bytes: st.size };
}

/**
 * SQLite + POSIX filesystem adapter for automatic pre-migration backups (workspaces-vas2).
 * Uses parameterized `VACUUM INTO ?` over the open better-sqlite3 handle into a private 0600-from-creation
 * staging file (via `umask(0o077)` around the synchronous VACUUM), verifies non-empty size, SQLite header,
 * `PRAGMA integrity_check`, and `schema_migrations` rows before atomically publishing to `destPath` via
 * `linkSync` + `unlinkSync`. On any failure, cleans up our staging file and only removes `destPath` if
 * this call created it (preserving any foreign file placed concurrently at `destPath`).
 */
export class SqliteMigrationBackupAdapter implements PreMigrationBackupPort {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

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
    const stagingPath = path.join(
      path.dirname(destPath),
      `.${path.basename(destPath)}.tmp-${String(process.pid)}-${randomBytes(6).toString("hex")}`,
    );
    if (lstatOrNull(stagingPath) !== null) {
      throw new Error(`Refused pre-migration backup: staging path ${stagingPath} already exists`);
    }

    let destCreatedByUs = false;
    try {
      const prevUmask = process.umask(PRIVATE_BACKUP_UMASK);
      try {
        this.db.prepare("VACUUM INTO ?").run(stagingPath);
      } finally {
        process.umask(prevUmask);
      }

      const st = fs.lstatSync(stagingPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Pre-migration backup at ${stagingPath} is not a regular file`);
      }
      fs.chmodSync(stagingPath, PRIVATE_BACKUP_FILE_MODE);

      const { bytes } = verifyPreMigrationBackupFile(stagingPath);

      if (lstatOrNull(destPath) !== null) {
        throw new Error(`Refused pre-migration backup: destination ${destPath} appeared concurrently`);
      }
      fs.linkSync(stagingPath, destPath);
      destCreatedByUs = true;
      fs.unlinkSync(stagingPath);
      return { bytes };
    } catch (err) {
      // Clean up our unique staging file (and any SQLite sidecars). Only touch destPath if this
      // call actually linked it — never unlink a foreign file that appeared concurrently at destPath.
      const cleanupTargets = [
        stagingPath,
        `${stagingPath}-journal`,
        `${stagingPath}-wal`,
        `${stagingPath}-shm`,
      ];
      if (destCreatedByUs) {
        cleanupTargets.push(
          destPath,
          `${destPath}-journal`,
          `${destPath}-wal`,
          `${destPath}-shm`,
        );
      }
      for (const candidate of cleanupTargets) {
        try {
          unlinkRegularIfPresent(candidate);
        } catch {
          // Best-effort cleanup of failed backup artifacts; original error is rethrown below.
        }
      }
      throw err;
    }
  }

  listManagedBackups(dir: string): ManagedBackupEntry[] {
    const entries: ManagedBackupEntry[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const fullPath = path.join(dir, entry.name);
      const st = lstatOrNull(fullPath);
      if (!st || st.isSymbolicLink() || !st.isFile()) continue;
      const valid = st.size > 0 && (!isManagedPreMigrationBackupFile(entry.name) || hasValidSqliteHeader(fullPath));
      entries.push({ name: entry.name, bytes: st.size, valid });
    }
    return entries;
  }

  listRegularFilesIfDirExists(dir: string): string[] {
    const dirStat = lstatOrNull(dir);
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return [];
    }
    const names: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink() || !entry.isFile()) continue;
      const fullPath = path.join(dir, entry.name);
      const st = lstatOrNull(fullPath);
      if (!st || st.isSymbolicLink() || !st.isFile()) continue;
      names.push(entry.name);
    }
    return names;
  }

  isPidAlive(pid: number): boolean {
    if (!Number.isSafeInteger(pid) || pid <= 0) return true;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") return false;
      // EPERM (alive process owned by another uid) or unexpected error -> fail-closed as alive.
      return true;
    }
  }

  unlinkBackupFile(filePath: string): void {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refused to prune non-regular backup entry: ${filePath}`);
    }
    fs.unlinkSync(filePath);
  }
}
