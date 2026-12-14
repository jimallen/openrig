// workspaces-lwpv P2 (R3): a claimer that does not wait (`rig destroy`) must not read a pruner's brief hold as a live owner. The pruner here is
// a connection of this process doing exactly the pruner's steps (lock without waiting, no file journal, unlink the journal and the lock,
// close), placed at the claimer's hooks, because a sweep cannot be paused half-way from the same thread. A live owner is a second process.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, linkSync, mkdtempSync, rmSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { createDatabaseOwnershipClaim } from "../src/adapters/sqlite-database-ownership.js";
import type { DatabaseOwnership } from "../src/domain/database-ownership.js";

const adapterUrl = pathToFileURL(fileURLToPath(new URL("../src/adapters/sqlite-database-ownership.ts", import.meta.url))).href;
const daemonRoot = fileURLToPath(new URL("..", import.meta.url));
const dirs: string[] = [];
const children: ChildProcess[] = [];
const held: Extract<DatabaseOwnership, { kind: "owned" }>[] = [];

afterEach(async () => {
  for (const ownership of held.splice(0)) ownership.release();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) { const exited = once(child, "exit"); child.kill("SIGKILL"); await exited; }
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): { db: string; root: string } {
  const dir = mkdtempSync(join(tmpdir(), "lwpv-grace-"));
  dirs.push(dir);
  return { db: join(dir, "openrig.sqlite"), root: join(dir, "owner-root") };
}

function identityLock(db: string, root: string): string {
  const st = statSync(db, { bigint: true });
  return join(root, `${st.dev.toString()}-${st.ino.toString()}.owner`);
}

/** Another spelling of `db` (a hard link in another folder): its legacy locks are not `db`'s, so a claim of it meets the identity lock. */
function alias(db: string): string {
  const dir = mkdtempSync(join(tmpdir(), "lwpv-alias-"));
  dirs.push(dir);
  const other = join(dir, "alias.sqlite");
  linkSync(db, other);
  return other;
}

/** A second process claims `db` through the real adapter on `root`, prints the outcome's kind and lock path, and holds what it got until it
 *  is killed. */
async function claimInChild(db: string, root: string): Promise<string> {
  const script = `const { createDatabaseOwnershipClaim } = await import(${JSON.stringify(adapterUrl)});
const { default: Database } = await import("better-sqlite3");
const outcome = createDatabaseOwnershipClaim(() => Database, () => ${JSON.stringify(root)})(${JSON.stringify(db)}, { waitMs: 0 });
process.stdout.write(outcome.kind + " " + outcome.lockPath + "\\n");
setInterval(() => { void outcome; }, 1 << 30);`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: daemonRoot, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let out = "";
  child.stdout?.setEncoding("utf8");
  for await (const chunk of child.stdout as AsyncIterable<string>) { out += chunk; if (out.includes("\n")) break; }
  return out.trim();
}

/** The pruner's (d): lock the file without waiting, keeping no file journal. */
function prunerHold(file: string): Database.Database {
  const lock = new Database(file, { fileMustExist: true, timeout: 0 });
  lock.pragma("locking_mode = EXCLUSIVE");
  lock.pragma("journal_mode = MEMORY");
  lock.exec("BEGIN EXCLUSIVE");
  return lock;
}

/** The pruner's (f) unlinks, while it holds the lock. */
function prunerUnlink(file: string): void {
  try { unlinkSync(`${file}-journal`); } catch { /* none */ }
  unlinkSync(file);
}

/** A database whose identity lock exists and is held by nobody. */
function unheldIdentityLock(db: string, root: string): string {
  const first = createDatabaseOwnershipClaim(() => Database, () => root)(db, { waitMs: 0, createIfMissing: true });
  expect(first.kind).toBe("owned");
  if (first.kind === "owned") first.release();
  const lock = identityLock(db, root);
  expect(existsSync(lock)).toBe(true);
  return lock;
}

describe("lwpv P2 (R3): a claimer that does not wait outlasts a pruner's hold", () => {
  it("(i) BUSY while the pruner holds the lock and has not yet unlinked it: the pruner finishes inside the claimer's first wait, and the claimer owns", async () => {
    const { db, root } = scratch();
    const lock = unheldIdentityLock(db, root);
    let pruner: Database.Database | null = null;
    let waits = 0;
    const claim = createDatabaseOwnershipClaim(() => Database, () => root, {
      onLockAttempt: (file) => { if (file === lock && pruner === null && waits === 0) pruner = prunerHold(lock); },
      waitBusy: () => {
        waits += 1;
        if (waits === 1 && pruner) { prunerUnlink(lock); pruner.close(); }
      },
    });
    const outcome = claim(db, { waitMs: 0 });
    expect(pruner).not.toBeNull();
    expect(outcome.kind).toBe("owned");
    if (outcome.kind === "owned") held.push(outcome);
    expect(waits).toBe(1);
    // The path names the inode the claimer holds: another process, claiming another spelling, is refused by the identity lock itself.
    expect(await claimInChild(alias(db), root)).toBe(`owned_elsewhere ${lock}`);
  });

  it("(ii) BUSY after the pruner unlinked the lock it holds: the changed path is tried again, and the claimer owns", async () => {
    const { db, root } = scratch();
    const lock = unheldIdentityLock(db, root);
    let pruner: Database.Database | null = null;
    let waits = 0;
    const claim = createDatabaseOwnershipClaim(() => Database, () => root, {
      // After the claimer opened the lock file and before it locks it: the pruner locks it and unlinks it, and still holds it.
      afterLockOpen: (file) => { if (file === lock && pruner === null) { pruner = prunerHold(lock); prunerUnlink(lock); } },
      waitBusy: () => { waits += 1; },
    });
    try {
      const outcome = claim(db, { waitMs: 0 });
      expect(pruner).not.toBeNull();
      expect(outcome.kind).toBe("owned");
      if (outcome.kind === "owned") held.push(outcome);
      expect(waits).toBe(0);
    } finally {
      (pruner as Database.Database | null)?.close();
    }
    expect(await claimInChild(alias(db), root)).toBe(`owned_elsewhere ${lock}`);
  });

  it("a waiting claimer that exhausts its deadline also takes the three no-wait looks", async () => {
    const { db, root } = scratch();
    unheldIdentityLock(db, root);
    expect((await claimInChild(db, root)).startsWith("owned ")).toBe(true);
    let waits = 0;
    const timeouts: number[] = [];
    const other = alias(db);
    const outcome = createDatabaseOwnershipClaim(() => Database, () => root, {
      onLockAttempt: (_file, timeout) => {
        timeouts.push(timeout);
        if (timeouts.length === 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
      },
      waitBusy: () => { waits += 1; },
    })(other, { waitMs: 100 });
    expect(outcome.kind).toBe("owned_elsewhere");
    expect(timeouts[0]).toBeGreaterThan(0);
    expect(timeouts.slice(1)).toEqual([0, 0, 0, 0]);
    expect(waits).toBe(3);
  });

  it("a waiting claimer past its deadline can acquire a transiently held identity on a look", () => {
    const { db, root } = scratch();
    const lock = unheldIdentityLock(db, root);
    const other = alias(db);
    let first = true;
    let pruner: Database.Database | null = null;
    let waits = 0;
    const outcome = createDatabaseOwnershipClaim(() => Database, () => root, {
      onLockAttempt: (file) => {
        if (first) {
          first = false;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
        } else if (file === lock && waits === 0 && pruner === null) pruner = prunerHold(lock);
      },
      waitBusy: () => { waits += 1; pruner?.close(); },
    })(other, { waitMs: 100 });
    expect(waits).toBe(1);
    expect(outcome.kind).toBe("owned");
    if (outcome.kind === "owned") held.push(outcome);
  });

  it("control: a live owner in another process is still owned_elsewhere, after exactly three short looks", async () => {
    const { db, root } = scratch();
    unheldIdentityLock(db, root);
    expect((await claimInChild(db, root)).startsWith("owned ")).toBe(true);
    let waits = 0;
    const outcome = createDatabaseOwnershipClaim(() => Database, () => root, { waitBusy: () => { waits += 1; } })(db, { waitMs: 0 });
    expect(outcome.kind).toBe("owned_elsewhere");
    expect(waits).toBe(3);
  });
});
