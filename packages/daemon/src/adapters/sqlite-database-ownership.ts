// workspaces-s4jl: the database-ownership lock, implemented with SQLite's own locks on the sibling lock file `<db>.owner`.
// `locking_mode = EXCLUSIVE` plus an open `BEGIN EXCLUSIVE` takes SQLite's exclusive lock and keeps it. These are fcntl locks: the same on
// Linux and macOS, released by the kernel when the holding process dies, and (through SQLite's own per-file table) refused to a second
// connection in the same process as well as to another process. Measured on sparky at release-7 d0b9c8e77.
//
// The SQLite binding is passed in, never imported here: the CLI loads better-sqlite3 only on first use (cli/src/sqlite-binding.ts), so a
// binding built for another Node reaches its runtime gate's fix instead of crashing every command at import (test/node-runtime-gate.test.ts).
import fs from "node:fs";
import type DatabaseConstructor from "better-sqlite3";
import { databaseOwnerLockPath, type ClaimDatabaseOwnership, type DatabaseOwnership } from "../domain/database-ownership.js";

/** A lock file that changes under the claim this many times in a row is reported, not chased. */
const MAX_CLAIM_ATTEMPTS = 3;

/** The lock file's identity as it lies on disk, never through a symlink. */
function fileIdentity(path: string): { dev: number; ino: number } | null {
  try {
    const stat = fs.lstatSync(path);
    return stat.isFile() ? { dev: stat.dev, ino: stat.ino } : null;
  } catch {
    return null;
  }
}

function errorCode(err: unknown): string | undefined {
  if (typeof err !== "object" || err === null || !("code" in err)) return undefined;
  return String(err.code);
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * The claim, over the SQLite binding `sqlite` returns (called on the first claim, not before). A claim takes the exclusive lock on
 * `<db>.owner`, creating that file (0600) if it is not there, and waits up to `waitMs` for a holder. The file is checked before and after
 * the lock is taken: one that was removed or replaced meanwhile (the lock taken is then on a file nobody else can find) is let go and the
 * claim is retried on the file now at the path.
 */
export function createDatabaseOwnershipClaim(sqlite: () => typeof DatabaseConstructor): ClaimDatabaseOwnership {
  return (dbPath, { waitMs }): DatabaseOwnership => {
    const lockPath = databaseOwnerLockPath(dbPath);
    for (let attempt = 0; attempt < MAX_CLAIM_ATTEMPTS; attempt += 1) {
      // Never open a descriptor of a lock file that exists: closing it would drop every lock this process holds on that file, a claim this
      // process already holds included (sqlite.org/howtocorrupt.html, section 2.2). Only a new file is created, exclusively, so the one
      // descriptor opened here is of an inode nobody can hold a lock on yet.
      try {
        fs.closeSync(fs.openSync(lockPath, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600));
      } catch (err) {
        if (errorCode(err) !== "EEXIST") return { kind: "unknown", lockPath, reason: `the lock file could not be created: ${message(err)}` };
      }
      const before = fileIdentity(lockPath);
      if (before === null) return { kind: "unknown", lockPath, reason: "the lock file is not a regular file" };

      let lock: DatabaseConstructor.Database | undefined;
      try {
        const Database = sqlite();
        lock = new Database(lockPath, { timeout: waitMs });
        lock.pragma("locking_mode = EXCLUSIVE");
        lock.exec("BEGIN EXCLUSIVE");
      } catch (err) {
        lock?.close();
        if (errorCode(err) === "SQLITE_BUSY") return { kind: "owned_elsewhere", lockPath };
        // A lock file moved or removed while the claim waited makes SQLite fail with an I/O error (measured: "disk I/O error" after
        // `rig destroy` moved a state root holding it): claim the file now at the path instead.
        const now = fileIdentity(lockPath);
        if (now === null || now.dev !== before.dev || now.ino !== before.ino) continue;
        return { kind: "unknown", lockPath, reason: `the lock could not be taken: ${message(err)}` };
      }

      const after = fileIdentity(lockPath);
      if (after !== null && after.dev === before.dev && after.ino === before.ino) {
        const held = lock;
        let released = false;
        return {
          kind: "owned",
          lockPath,
          release: () => {
            if (released) return;
            released = true;
            held.close();
          },
        };
      }
      lock.close();
    }
    return { kind: "unknown", lockPath, reason: `the lock file changed ${MAX_CLAIM_ATTEMPTS} times while it was being claimed` };
  };
}
