// Database ownership uses SQLite exclusive locks. The legacy path locks keep same-spelling older daemons compatible; the identity lock
// makes every new claimer of one inode meet even when the database has hard-link, symlink, or bind-mount aliases.
// The SQLite binding remains lazy: the CLI must pass its runtime gate before loading better-sqlite3.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type DatabaseConstructor from "better-sqlite3";
import {
  databaseOwnerLockPath, sameDatabaseIdentity,
  type ClaimDatabaseOwnership, type DatabaseIdentity, type DatabaseOwnership, type LockPruneReport, type PruneUnheldLocks,
} from "../domain/database-ownership.js";

const MAX_CLAIM_ATTEMPTS = 3;
/** workspaces-lwpv P2: a lock attempted with no time left, whose path did not change, gets these short looks before `owned_elsewhere`.
 *  This includes both no-wait claims and a waiting claim whose deadline elapsed before it reached this lock. The looks can let a waiting
 *  claim acquire a transiently held lock after its deadline; they are not attempts, since MAX_CLAIM_ATTEMPTS counts path changes. */
export const BUSY_GRACE_MS = 5;
export const BUSY_GRACE_RETRIES = 3;
/** workspaces-lwpv P3(c): the default age under which the pruner leaves a lock file alone (liveness only, see PruneUnheldLocks). */
export const LOCK_PRUNE_GRACE_MS = 60_000;
type Held = Extract<DatabaseOwnership, { kind: "owned" }>;
/** Test hooks of a claim; production passes none. `waitBusy` is how a claimer waits between its looks (P2); the default sleeps. */
export interface ClaimHooks {
  afterIdentity?: (identity: DatabaseIdentity) => void;
  onLockAttempt?: (file: string, timeoutMs: number) => void;
  afterLockOpen?: (file: string) => void;
  waitBusy?: (ms: number) => void;
}

function sleepSync(ms: number): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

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
export function databaseOwnershipRoot(root: string = path.join(os.userInfo().homedir, ".local", "state", "openrig", "db-owner")): string {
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

/** The identity lock's file name under the root. */
export function identityLockName(identity: DatabaseIdentity): string { return `${String(identity.device)}-${String(identity.inode)}.owner`; }
const IDENTITY_LOCK_NAME = /^[0-9]+-[0-9]+\.owner$/;
const JOURNAL = "-journal";

/** Take one lock, validating that the path still names the inode SQLite locked. */
function takeLock(file: string, sqlite: () => typeof DatabaseConstructor, deadline: number, hooks: ClaimHooks): DatabaseOwnership {
  let looksLeft = BUSY_GRACE_RETRIES;
  for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
    try { prepareLock(file); }
    catch (err) { return { kind: "unknown", lockPath: file, reason: `the lock file could not be prepared: ${message(err)}` }; }
    const before = fileIdentity(file, false);
    if (!before) return { kind: "unknown", lockPath: file, reason: "the lock file is not a regular file" };
    let lock: DatabaseConstructor.Database | undefined;
    let timeout = 0;
    try {
      const Database = sqlite();
      timeout = Math.max(0, deadline - Date.now());
      hooks.onLockAttempt?.(file, timeout);
      lock = new Database(file, { timeout });
      hooks.afterLockOpen?.(file);
      lock.pragma("locking_mode = EXCLUSIVE");
      lock.exec("BEGIN EXCLUSIVE");
    } catch (err) {
      lock?.close();
      const now = fileIdentity(file, false);
      const pathChanged = !now || !sameDatabaseIdentity(now, before);
      if (errorCode(err) === "SQLITE_BUSY") {
        // workspaces-lwpv P2: a pruner holds a lock file for a moment before it removes it. A lock whose path changed is tried again; a
        // claimer with no time left looks again a few times before it reads an unchanged path as a live owner.
        if (pathChanged) continue;
        if (timeout === 0 && looksLeft > 0) {
          looksLeft -= 1;
          (hooks.waitBusy ?? sleepSync)(BUSY_GRACE_MS);
          attempt -= 1;
          continue;
        }
        return { kind: "owned_elsewhere", lockPath: file };
      }
      if (pathChanged) continue;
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
  return { kind: "unknown", lockPath: file, reason: `the lock file changed ${String(MAX_CLAIM_ATTEMPTS)} times while it was being claimed` };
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
  hooks: ClaimHooks = {},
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
      const canonical = takeLock(canonicalLock, sqlite, deadline, hooks);
      if (canonical.kind !== "owned") return canonical;
      held.push(canonical);
      const canonicalId = fileIdentity(canonicalLock, false);
      const givenId = fileIdentity(givenLock, false);
      if (!canonicalId || !givenId) { release(); continue; }
      if (!sameDatabaseIdentity(canonicalId, givenId)) {
        const given = takeLock(givenLock, sqlite, deadline, hooks);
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
          const lockPath = path.join(databaseOwnershipRoot(root()), identityLockName(identity));
          const inode = takeLock(lockPath, sqlite, deadline, hooks);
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
    return { kind: "unknown", lockPath: givenLock, reason: `the database changed ${String(MAX_CLAIM_ATTEMPTS)} times while it was being claimed` };
  };
}

/** Test hooks of a sweep; production passes none. `beforeOpen` runs after a candidate's lstat, `afterLock` while the pruner holds it,
 *  `afterUnlink` between its unlinks and its close. */
export interface PruneHooks {
  beforeOpen?: (file: string) => void;
  afterLock?: (file: string) => void;
  afterUnlink?: (file: string) => void;
}

/**
 * workspaces-lwpv: remove the identity lock files under the root that no process holds (PruneUnheldLocks). Per candidate, an exact
 * `<dev>-<ino>.owner` name only: lstat it (a private regular file with one link, older than the grace), lock it without waiting on a
 * connection that keeps no file journal, check that the path still names the inode it locked, and then, holding the lock, unlink the
 * journal and the lock file, and close. A lock it cannot take is held by another process and is left. It never creates a lock file.
 */
function* pruneLockSteps(sqlite: () => typeof DatabaseConstructor, root: () => string, hooks: PruneHooks,
  { held, graceMs }: Parameters<PruneUnheldLocks>[0]): Generator<void, LockPruneReport> {
  const dir = databaseOwnershipRoot(root());
  const own = new Set(held.map(identityLockName));
  const uid = process.getuid?.();
  const now = Date.now();
  const removed: string[] = [];
  const busy: string[] = [];
  const skipped: { name: string; reason: string }[] = [];
  const names = fs.readdirSync(dir).sort();
  const present = new Set(names);
  for (const name of names) {
    // A cooperative driver can yield here: the previous candidate's lock has been closed.
    yield;
    if (!IDENTITY_LOCK_NAME.test(name)) {
      // A journal goes with its lock; one whose lock is gone, and every other name, is left and named.
      const lockOfJournal = name.endsWith(JOURNAL) ? name.slice(0, -JOURNAL.length) : null;
      if (!(lockOfJournal && IDENTITY_LOCK_NAME.test(lockOfJournal) && present.has(lockOfJournal))) {
        skipped.push({ name, reason: lockOfJournal && IDENTITY_LOCK_NAME.test(lockOfJournal) ? "a journal without its lock" : "not an identity lock name" });
      }
      continue;
    }
    if (own.has(name)) { skipped.push({ name, reason: "held by this process" }); continue; }
    const file = path.join(dir, name);
    let st: fs.BigIntStats;
    try { st = fs.lstatSync(file, { bigint: true }); }
    catch { skipped.push({ name, reason: "gone before it was checked" }); continue; }
    if (!st.isFile() || st.nlink !== 1n || (uid !== undefined && st.uid !== BigInt(uid))) {
      skipped.push({ name, reason: "not a regular file of this user with one link" });
      continue;
    }
    if (Number(st.ctimeMs) > now - graceMs) { skipped.push({ name, reason: "fresh" }); continue; }
    const before: DatabaseIdentity = { device: st.dev, inode: st.ino };
    let lock: DatabaseConstructor.Database | undefined;
    try {
      const Database = sqlite();
      hooks.beforeOpen?.(file);
      lock = new Database(file, { fileMustExist: true, timeout: 0 });
      lock.pragma("locking_mode = EXCLUSIVE");
      lock.pragma("journal_mode = MEMORY");
      lock.exec("BEGIN EXCLUSIVE");
    } catch (err) {
      lock?.close();
      if (errorCode(err) === "SQLITE_BUSY") busy.push(name);
      else skipped.push({ name, reason: `could not be locked: ${message(err)}` });
      continue;
    }
    try {
      hooks.afterLock?.(file);
      const after = fileIdentity(file, false);
      if (!after || !sameDatabaseIdentity(before, after)) { skipped.push({ name, reason: "changed while it was being locked" }); continue; }
      try { fs.unlinkSync(`${file}${JOURNAL}`); }
      catch (err) { if (errorCode(err) !== "ENOENT") throw err; }
      fs.unlinkSync(file);
      hooks.afterUnlink?.(file);
      removed.push(name);
    } catch (err) {
      skipped.push({ name, reason: `could not be removed: ${message(err)}` });
    } finally {
      lock.close();
    }
  }
  return { removed, held: busy, skipped };
}

/** Synchronous driver for callers that require the complete report immediately. */
export function createLockPruner(sqlite: () => typeof DatabaseConstructor, root: () => string, hooks: PruneHooks = {}): PruneUnheldLocks {
  return (options) => {
    const steps = pruneLockSteps(sqlite, root, hooks, options);
    for (;;) {
      const step = steps.next();
      if (step.done) return step.value;
    }
  };
}

/** The same sweep, yielding between batches without holding any candidate lock across turns. */
export function createCooperativeLockPruner(sqlite: () => typeof DatabaseConstructor, root: () => string, hooks: PruneHooks = {}) {
  return async (options: Parameters<PruneUnheldLocks>[0]): Promise<LockPruneReport> => {
    const steps = pruneLockSteps(sqlite, root, hooks, options);
    for (;;) {
      for (let count = 0; count < 16; count += 1) {
        const step = steps.next();
        if (step.done) return step.value;
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };
}
