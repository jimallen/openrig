import path from "node:path";

/** Sibling directory beside the daemon SQLite file that holds automatic pre-migration backups (workspaces-vas2). */
export const PRE_MIGRATION_BACKUPS_FOLDER = "pre-migration-backups";

/** Default number of managed pre-migration backups to retain per database. */
export const DEFAULT_PRE_MIGRATION_BACKUP_KEEP = 5;

/** Optional environment override for the pre-migration backup retention count (positive integer). */
export const PRE_MIGRATION_BACKUP_KEEP_ENV = "OPENRIG_PRE_MIGRATION_BACKUP_KEEP";

const MANAGED_BACKUP_PREFIX = "openrig-pre-migration-";
const MANAGED_BACKUP_FILE_RE = /^openrig-pre-migration-\d{8}T\d{6}\.\d{3}Z-before-[A-Za-z0-9._-]+\.sqlite$/;
const MANAGED_BACKUP_STAGING_FILE_RE =
  /^\.openrig-pre-migration-\d{8}T\d{6}\.\d{3}Z-before-[A-Za-z0-9._-]+\.sqlite\.tmp-([1-9]\d*)-[0-9a-f]{12}$/;
const MAX_POSIX_PID = 2_147_483_647;

export type PreMigrationBackupSkipReason = "in_memory" | "fresh_db" | "no_pending_migrations";

export type PreMigrationBackupPlan =
  | { action: "skip"; reason: PreMigrationBackupSkipReason }
  | {
      action: "backup";
      backupDir: string;
      fileName: string;
      backupPath: string;
      keep: number;
      firstPending: string;
      pendingNames: readonly string[];
    };

export type PreMigrationBackupOutcome =
  | { status: "skipped"; reason: PreMigrationBackupSkipReason }
  | {
      status: "created";
      backupPath: string;
      bytes: number;
      firstPending: string;
      pendingCount: number;
      pruned: readonly string[];
      kept: number;
      keep: number;
    };

/** Metadata for one candidate file inside the pre-migration backup directory. */
export interface ManagedBackupEntry {
  readonly name: string;
  readonly bytes: number;
  /** False when the file is empty or fails structural SQLite-header check; ineligible for retention slots. */
  readonly valid?: boolean;
}

/** Outbound port for SQLite/filesystem pre-migration backup operations. */
export interface PreMigrationBackupPort {
  /** Ensure the private backup directory exists (0700) and is a real directory, never a symlink. */
  ensurePrivateBackupDir(dir: string): void;
  /** Snapshot the open SQLite database into a new 0600 file at `destPath` and verify integrity + schema. */
  vacuumIntoAndVerify(destPath: string): { bytes: number };
  /** List regular non-symlink entries directly inside `dir` with their byte sizes and header validity. */
  listManagedBackups(dir: string): readonly ManagedBackupEntry[];
  /**
   * List regular non-symlink filenames inside `dir` when `dir` already exists as a real non-symlink directory.
   * Returns an empty list if `dir` does not exist or is not a real directory (never creates or follows symlinks).
   */
  listRegularFilesIfDirExists(dir: string): readonly string[];
  /** Check whether `pid` is currently alive (treats EPERM as alive, ESRCH as dead). */
  isPidAlive(pid: number): boolean;
  /** Remove one verified regular non-symlink backup file. */
  unlinkBackupFile(filePath: string): void;
}

/**
 * Parse and validate the retention count `N` (positive integer).
 * Empty / absent values return `DEFAULT_PRE_MIGRATION_BACKUP_KEEP`; invalid values throw fail-closed.
 */
export function parsePreMigrationBackupKeep(raw: string | number | null | undefined): number {
  if (raw === undefined || raw === null) return DEFAULT_PRE_MIGRATION_BACKUP_KEEP;
  if (typeof raw === "number") {
    if (!Number.isInteger(raw) || raw < 1) {
      throw new Error(`Invalid pre-migration backup retention count ${String(raw)}: must be a positive integer (>= 1)`);
    }
    return raw;
  }
  const trimmed = raw.trim();
  if (trimmed === "") return DEFAULT_PRE_MIGRATION_BACKUP_KEEP;
  if (!/^[1-9]\d*$/.test(trimmed)) {
    throw new Error(`Invalid ${PRE_MIGRATION_BACKUP_KEEP_ENV}=${JSON.stringify(raw)}: must be a positive integer (>= 1)`);
  }
  return Number.parseInt(trimmed, 10);
}

/**
 * Sibling backup directory path for a database file. Preserves any `link/..` spelling in `dirname(dbPath)`
 * so callers such as `instanceCredentialPaths` match OS path resolution (workspaces-pwp3).
 */
export function preMigrationBackupDirForDb(dbPath: string): string {
  const dir = path.dirname(dbPath);
  return dir === path.sep
    ? `${path.sep}${PRE_MIGRATION_BACKUPS_FOLDER}`
    : `${dir}${path.sep}${PRE_MIGRATION_BACKUPS_FOLDER}`;
}

/** Format a UTC timestamp as a compact, filename-safe, lexicographically sortable token (`YYYYMMDDTHHMMSS.SSSZ`). */
export function formatPreMigrationBackupTimestamp(now: Date): string {
  const iso = now.toISOString();
  // 2026-12-08T15:45:00.123Z -> 20261208T154500.123Z
  return iso.replace(/-/g, "").replace(/:/g, "");
}

/** Normalize a migration name into a safe single-segment filename stem. */
export function sanitizeMigrationStem(migrationName: string): string {
  const withoutExt = migrationName.replace(/\.sql$/i, "");
  const cleaned = withoutExt.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+|\.+$/g, "");
  return cleaned.length > 0 ? cleaned : "migration";
}

/** Strict grammar check so retention pruning never touches unrelated files placed in the backup folder. */
export function isManagedPreMigrationBackupFile(fileName: string): boolean {
  return MANAGED_BACKUP_FILE_RE.test(fileName);
}

/**
 * Parse the owning PID from a managed pre-migration staging filename
 * (`.openrig-pre-migration-<ts>-before-<stem>.sqlite.tmp-<pid>-<12hex>`).
 * Returns `null` for any other filename so startup staging sweeps never touch unrelated files.
 */
export function parsePreMigrationStagingPid(fileName: string): number | null {
  const match = MANAGED_BACKUP_STAGING_FILE_RE.exec(fileName);
  const pidToken = match?.[1];
  if (pidToken === undefined) return null;
  const pid = Number.parseInt(pidToken, 10);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_POSIX_PID) return null;
  return pid;
}

/**
 * Select stale staging filenames matching the exact pre-migration staging pattern whose owning PID
 * is no longer alive. Live PIDs and non-matching filenames are always preserved.
 */
export function selectStaleStagingFiles(
  fileNames: readonly string[],
  isPidAlive: (pid: number) => boolean,
): string[] {
  const stale: string[] = [];
  for (const name of fileNames) {
    const pid = parsePreMigrationStagingPid(name);
    if (pid === null) continue;
    if (!isPidAlive(pid)) {
      stale.push(name);
    }
  }
  stale.sort();
  return stale;
}

/**
 * Sweep stale pre-migration staging files left behind by a crashed process (e.g. between
 * `linkSync` and `unlinkSync`). Only exact-pattern regular non-symlink files whose PID is dead
 * are removed; live PIDs, symlinks, directories, and unrelated files are preserved.
 */
export function sweepStalePreMigrationStagingFiles(
  backupDir: string,
  port: Pick<PreMigrationBackupPort, "listRegularFilesIfDirExists" | "isPidAlive" | "unlinkBackupFile">,
  log?: (message: string) => void,
): string[] {
  const candidates = port.listRegularFilesIfDirExists(backupDir);
  const stale = selectStaleStagingFiles(candidates, (pid) => port.isPidAlive(pid));
  const removed: string[] = [];
  for (const name of stale) {
    const stalePath = path.join(backupDir, name);
    try {
      port.unlinkBackupFile(stalePath);
      removed.push(name);
    } catch (err) {
      log?.(
        `pre-migration backup staging sweep warning: could not remove ${stalePath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (removed.length > 0) {
    log?.(`pre-migration backup swept stale staging: removed=${String(removed.length)}`);
  }
  return removed;
}

/** Pure decision: whether daemon startup must take a pre-migration backup and where it goes. */
export function planPreMigrationBackup(input: {
  dbPath: string;
  appliedCount: number;
  pendingNames: readonly string[];
  now: Date;
  keep: number;
}): PreMigrationBackupPlan {
  if (!input.dbPath || input.dbPath === ":memory:") {
    return { action: "skip", reason: "in_memory" };
  }
  if (input.appliedCount <= 0) {
    return { action: "skip", reason: "fresh_db" };
  }
  const firstPending = input.pendingNames[0];
  if (firstPending === undefined) {
    return { action: "skip", reason: "no_pending_migrations" };
  }
  const backupDir = preMigrationBackupDirForDb(input.dbPath);
  const stamp = formatPreMigrationBackupTimestamp(input.now);
  const stem = sanitizeMigrationStem(firstPending);
  const fileName = `${MANAGED_BACKUP_PREFIX}${stamp}-before-${stem}.sqlite`;
  const backupPath = path.join(backupDir, fileName);
  return {
    action: "backup",
    backupDir,
    fileName,
    backupPath,
    keep: input.keep,
    firstPending,
    pendingNames: input.pendingNames,
  };
}

/**
 * Partition backup directory entries into newest `keep` real managed backups to retain and older
 * real managed backups to prune. Non-managed filenames and empty/invalid entries (bytes <= 0 or
 * valid === false) never occupy retention slots and can never displace a real backup.
 */
export function selectBackupsToPrune(
  entries: readonly (string | ManagedBackupEntry)[],
  keep: number,
  alwaysKeepFileName?: string,
): { kept: string[]; prune: string[] } {
  const managed: string[] = [];
  for (const entry of entries) {
    if (typeof entry === "string") {
      if (isManagedPreMigrationBackupFile(entry)) managed.push(entry);
    } else if (isManagedPreMigrationBackupFile(entry.name) && entry.bytes > 0 && entry.valid !== false) {
      managed.push(entry.name);
    }
  }
  // Fixed-width UTC timestamp prefix makes reverse code-unit sort strictly newest-first.
  managed.sort((a, b) => (a === b ? 0 : a > b ? -1 : 1));
  const kept: string[] = [];
  const prune: string[] = [];
  for (const name of managed) {
    if (name === alwaysKeepFileName || kept.length < keep) {
      kept.push(name);
    } else {
      prune.push(name);
    }
  }
  // If `alwaysKeepFileName` appeared past index `keep - 1` (clock skew), evict the oldest kept non-protected file.
  while (kept.length > keep) {
    let evictIdx = -1;
    for (let i = kept.length - 1; i >= 0; i -= 1) {
      if (kept[i] !== alwaysKeepFileName) {
        evictIdx = i;
        break;
      }
    }
    if (evictIdx < 0) break;
    const [evicted] = kept.splice(evictIdx, 1);
    if (evicted) prune.push(evicted);
  }
  return { kept, prune };
}

/**
 * Domain orchestrator: take a verified pre-migration SQLite backup when an existing migrated DB has
 * pending migrations, name it via `log`, and prune older managed backups down to the last `N`.
 * Fails closed (throws) if creating or verifying the backup fails so no migration mutates an unbacked DB.
 */
export function runPreMigrationBackup(
  input: {
    dbPath: string;
    appliedCount: number;
    pendingNames: readonly string[];
    now: Date;
    keep?: string | number | null | undefined;
  },
  port: PreMigrationBackupPort,
  log?: (message: string) => void,
): PreMigrationBackupOutcome {
  const keep = parsePreMigrationBackupKeep(input.keep);
  const plan = planPreMigrationBackup({
    dbPath: input.dbPath,
    appliedCount: input.appliedCount,
    pendingNames: input.pendingNames,
    now: input.now,
    keep,
  });
  if (input.dbPath && input.dbPath !== ":memory:") {
    sweepStalePreMigrationStagingFiles(preMigrationBackupDirForDb(input.dbPath), port, log);
  }
  if (plan.action === "skip") {
    return { status: "skipped", reason: plan.reason };
  }

  port.ensurePrivateBackupDir(plan.backupDir);
  const { bytes } = port.vacuumIntoAndVerify(plan.backupPath);
  log?.(
    `pre-migration backup created: ${plan.backupPath} (bytes=${String(bytes)}, integrity=ok, pending=${String(plan.pendingNames.length)}, first=${plan.firstPending})`,
  );

  const existing = port.listManagedBackups(plan.backupDir);
  const { kept, prune } = selectBackupsToPrune(existing, plan.keep, plan.fileName);
  const pruned: string[] = [];
  for (const oldName of prune) {
    const oldPath = path.join(plan.backupDir, oldName);
    try {
      port.unlinkBackupFile(oldPath);
      pruned.push(oldName);
    } catch (err) {
      log?.(
        `pre-migration backup prune warning: could not remove ${oldPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (pruned.length > 0) {
    log?.(`pre-migration backup pruned: removed=${String(pruned.length)} kept=${String(kept.length)} (limit=${String(plan.keep)})`);
  }

  return {
    status: "created",
    backupPath: plan.backupPath,
    bytes,
    firstPending: plan.firstPending,
    pendingCount: plan.pendingNames.length,
    pruned,
    kept: kept.length,
    keep: plan.keep,
  };
}
