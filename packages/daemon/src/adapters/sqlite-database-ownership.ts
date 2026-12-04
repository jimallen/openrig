// Database ownership uses SQLite exclusive locks. The legacy path locks keep same-spelling older daemons compatible; the identity lock
// makes every new claimer of one inode meet even when the database has hard-link, symlink, or bind-mount aliases.
// The SQLite binding remains lazy: the CLI must pass its runtime gate before loading better-sqlite3.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type DatabaseConstructor from "better-sqlite3";
import { databaseOwnerLockPath, sameDatabaseIdentity, type ClaimDatabaseOwnership, type DatabaseIdentity, type DatabaseOwnership } from "../domain/database-ownership.js";

const MAX_CLAIM_ATTEMPTS = 3;
type Held = Extract<DatabaseOwnership, { kind: "owned" }>;

function errorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  return String(err.code);
}
function message(err: unknown): string { return err instanceof Error ? err.message : String(err); }
function fileIdentity(file: string, follow: boolean): DatabaseIdentity | null {
  try {
    const st = follow ? fs.statSync(file, { bigint: true }) : fs.lstatSync(file, { bigint: true });
    return st.isFile() ? { device: st.dev, inode: st.ino } : null;
  } catch { return null; }
}

/** The one host/user lock root. It comes from the account database, not HOME or any XDG/TMP environment setting. */
export function databaseOwnershipRoot(root = path.join(os.userInfo().homedir, ".local", "state", "openrig", "db-owner")): string {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(root);
  if (!st.isDirectory() || st.isSymbolicLink() || st.uid !== process.getuid?.() || (st.mode & 0o022) !== 0) {
    throw new Error("database ownership root is not a private directory owned by this user");
  }
  return root;
}

/** Prepare without ever opening an existing lock inode: closing such a descriptor would drop this process's SQLite locks. */
function prepareLock(file: string): void {
  try { fs.closeSync(fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600)); }
  catch (err) { if (errorCode(err) !== "EEXIST") throw err; }
  if (fileIdentity(file, false) === null) throw new Error("the lock file is not a regular file");
}

/** Take one lock, validating that the path still names the inode SQLite locked. */
function takeLock(file: string, sqlite: () => typeof DatabaseConstructor, deadline: number, onAttempt?: (file: string, timeoutMs: number) => void): DatabaseOwnership {
  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
    try { prepareLock(file); }
    catch (err) { return { kind: "unknown", lockPath: file, reason: `the lock file could not be prepared: ${message(err)}` }; }
    const before = fileIdentity(file, false);
    if (!before) return { kind: "unknown", lockPath: file, reason: "the lock file is not a regular file" };
    let lock: DatabaseConstructor.Database | undefined;
    try {
      const Database = sqlite();
      const timeout = Math.max(0, deadline - Date.now());
      onAttempt?.(file, timeout);
      lock = new Database(file, { timeout });
      lock.pragma("locking_mode = EXCLUSIVE");
      lock.exec("BEGIN EXCLUSIVE");
    } catch (err) {
      lock?.close();
      if (errorCode(err) === "SQLITE_BUSY") return { kind: "owned_elsewhere", lockPath: file };
      const now = fileIdentity(file, false);
      if (!now || !sameDatabaseIdentity(now, before)) continue;
      return { kind: "unknown", lockPath: file, reason: `the lock could not be taken: ${message(err)}` };
    }
    const after = fileIdentity(file, false);
    if (after && sameDatabaseIdentity(before, after)) {
      const held = lock;
      let released = false;
      return { kind: "owned", lockPath: file, release: () => { if (!released) { released = true; held.close(); } } };
    }
    lock.close();
  }
  return { kind: "unknown", lockPath: file, reason: `the lock file changed ${MAX_CLAIM_ATTEMPTS} times while it was being claimed` };
}

/** The canonical file spelling when present; on ENOENT, canonicalize its parent without opening the database. */
function canonicalDatabase(dbPath: string): string {
  try { return fs.realpathSync(dbPath); }
  catch (err) {
    if (errorCode(err) !== "ENOENT") throw err;
    return path.join(fs.realpathSync(path.dirname(dbPath)), path.basename(dbPath));
  }
}

/** Claim canonical legacy, given legacy, then inode lock, sharing one deadline; the caller holds every acquired lock until release. */
export function createDatabaseOwnershipClaim(
  sqlite: () => typeof DatabaseConstructor,
  root: () => string,
  hooks: { afterIdentity?: (identity: DatabaseIdentity) => void; onLockAttempt?: (file: string, timeoutMs: number) => void } = {},
): ClaimDatabaseOwnership {
  return (dbPath, { waitMs, createIfMissing = false }): DatabaseOwnership => {
    const deadline = Date.now() + Math.max(0, waitMs);
    const givenLock = databaseOwnerLockPath(path.resolve(dbPath));
    for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
      const held: Held[] = [];
      const release = () => { for (const lock of held.reverse()) lock.release(); };
      let canonicalLock: string;
      try {
        canonicalLock = databaseOwnerLockPath(canonicalDatabase(dbPath));
        prepareLock(canonicalLock);
        prepareLock(givenLock);
      } catch (err) {
        return { kind: "unknown", lockPath: givenLock, reason: `the legacy lock could not be prepared: ${message(err)}` };
      }
      const canonical = takeLock(canonicalLock, sqlite, deadline, hooks.onLockAttempt);
      if (canonical.kind !== "owned") return canonical;
      held.push(canonical);
      const canonicalId = fileIdentity(canonicalLock, false);
      const givenId = fileIdentity(givenLock, false);
      if (!canonicalId || !givenId) { release(); continue; }
      if (!sameDatabaseIdentity(canonicalId, givenId)) {
        const given = takeLock(givenLock, sqlite, deadline, hooks.onLockAttempt);
        if (given.kind !== "owned") { release(); return given; }
        held.push(given);
      }
      let identity: DatabaseIdentity | null = null;
      try {
        try {
          const st = fs.statSync(dbPath, { bigint: true });
          if (!st.isFile()) throw new Error("database is not a regular file");
          identity = { device: st.dev, inode: st.ino };
        } catch (err) {
          if (errorCode(err) !== "ENOENT") throw err;
          if (createIfMissing) {
            try { fs.closeSync(fs.openSync(dbPath, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)); }
            catch (createError) { if (errorCode(createError) !== "EEXIST") throw createError; }
            const st = fs.statSync(dbPath, { bigint: true });
            if (!st.isFile()) throw new Error("database is not a regular file", { cause: err });
            identity = { device: st.dev, inode: st.ino };
            if (databaseOwnerLockPath(canonicalDatabase(dbPath)) !== canonicalLock) { release(); continue; }
          }
        }
        if (identity) {
          hooks.afterIdentity?.(identity);
          const lockPath = path.join(databaseOwnershipRoot(root()), `${identity.device}-${identity.inode}.owner`);
          const inode = takeLock(lockPath, sqlite, deadline, hooks.onLockAttempt);
          if (inode.kind !== "owned") { release(); return inode; }
          held.push(inode);
          const after = fileIdentity(dbPath, true);
          if (!after || !sameDatabaseIdentity(identity, after)) { release(); continue; }
        }
        let released = false;
        return { kind: "owned", lockPath: canonicalLock, ...(identity ? { identity } : {}), release: () => { if (!released) { released = true; release(); } } };
      } catch (err) {
        release();
        return { kind: "unknown", lockPath: givenLock, reason: `the database identity could not be claimed: ${message(err)}` };
      }
    }
    return { kind: "unknown", lockPath: givenLock, reason: `the database changed ${MAX_CLAIM_ATTEMPTS} times while it was being claimed` };
  };
}
