import { must } from "./helpers/must.js";
// workspaces-lwpv: the identity lock pruner. It removes only lock files no process holds, only while it holds them, and never creates one.
// Every row runs on a private root (the pruner's root parameter); a live holder is a second process, and interleavings are placed at hooks.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { closeSync, existsSync, linkSync, mkdtempSync, openSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { createDatabaseOwnershipClaim, createLockPruner, identityLockName } from "../src/adapters/sqlite-database-ownership.js";
import { claimDaemonDatabase, sweepOwnershipLocks } from "../src/daemon-database-claim.js";
import type { DatabaseIdentity, DatabaseOwnership, LockPruneReport } from "../src/domain/database-ownership.js";

const adapterUrl = pathToFileURL(fileURLToPath(new URL("../src/adapters/sqlite-database-ownership.ts", import.meta.url))).href;
const daemonRoot = fileURLToPath(new URL("..", import.meta.url));
const dirs: string[] = [];
const children: ChildProcess[] = [];
const held: Array<{ release: () => void }> = [];

afterEach(async () => {
  for (const ownership of held.splice(0)) ownership.release();
  for (const child of children.splice(0)) await kill(child);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), "lwpv-prune-"));
  dirs.push(dir);
  return dir;
}

function identityOf(db: string): DatabaseIdentity {
  const st = statSync(db, { bigint: true });
  return { device: st.dev, inode: st.ino };
}

function inodeOf(file: string): bigint { return statSync(file, { bigint: true }).ino; }

/** Claim `db` on `root` in this process; the caller keeps it until the row ends unless it releases it. */
function claimHere(db: string, root: string): Extract<DatabaseOwnership, { kind: "owned" }> {
  const outcome = createDatabaseOwnershipClaim(() => Database, () => root)(db, { waitMs: 0, createIfMissing: true });
  expect(outcome.kind).toBe("owned");
  if (outcome.kind !== "owned") throw new Error("not owned");
  held.push(outcome);
  return outcome;
}

/** A database with an identity lock under `root` that nobody holds (claimed and released). */
function unheldLock(dir: string, root: string, name = "db.sqlite"): { db: string; lock: string } {
  const db = join(dir, name);
  claimHere(db, root).release();
  const lock = join(root, identityLockName(identityOf(db)));
  expect(existsSync(lock)).toBe(true);
  return { db, lock };
}

/** Hold a lock file the way a claimer does (create it if absent, lock it exclusively), in this process. */
function holdLockFile(file: string): Database.Database {
  const lock = new Database(file, { timeout: 0 });
  lock.pragma("locking_mode = EXCLUSIVE");
  lock.exec("BEGIN EXCLUSIVE");
  held.push({ release: () => lock.close() });
  return lock;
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
async function claimInChild(db: string, root: string): Promise<{ child: ChildProcess; kind: string; lockPath: string }> {
  const script = `const { createDatabaseOwnershipClaim } = await import(${JSON.stringify(adapterUrl)});
const { default: Database } = await import("better-sqlite3");
const outcome = createDatabaseOwnershipClaim(() => Database, () => ${JSON.stringify(root)})(${JSON.stringify(db)}, { waitMs: 0, createIfMissing: true });
process.stdout.write(outcome.kind + " " + outcome.lockPath + "\\n");
setInterval(() => { void outcome; }, 1 << 30);`;
  const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: daemonRoot, stdio: ["ignore", "pipe", "pipe"] });
  children.push(child);
  let out = "";
  child.stdout?.setEncoding("utf8");
  for await (const chunk of child.stdout as AsyncIterable<string>) { out += chunk; if (out.includes("\n")) break; }
  const [kind = "", lockPath = ""] = out.trim().split(" ");
  return { child, kind, lockPath };
}

/** Another process, claiming another spelling of `db`, is refused by the identity lock `lock` itself. */
async function identityLockRefuses(db: string, root: string, lock: string): Promise<void> {
  const other = await claimInChild(alias(db), root);
  expect(other.kind).toBe("owned_elsewhere");
  expect(other.lockPath).toBe(lock);
}

function prune(root: string, opts: { held?: DatabaseIdentity[]; graceMs?: number } = {}, hooks: Parameters<typeof createLockPruner>[2] = {}): LockPruneReport {
  return createLockPruner(() => Database, () => root, hooks)({ held: opts.held ?? [], graceMs: opts.graceMs ?? 0 });
}

function reasonOf(report: LockPruneReport, name: string): string | undefined {
  return report.skipped.find((s) => s.name === name)?.reason;
}

describe("lwpv: the identity lock pruner", () => {
  it("R1: an unheld lock and the journal a killed holder left are removed; a lock another process holds survives, and still refuses a claimer", async () => {
    const dir = scratch();
    const root = join(dir, "root");
    const released = unheldLock(dir, root, "released.sqlite");
    // A holder killed while it held its lock leaves the journal SQLite made at BEGIN EXCLUSIVE.
    const killedDb = join(dir, "killed.sqlite");
    const killed = await claimInChild(killedDb, root);
    expect(killed.kind).toBe("owned");
    await kill(killed.child);
    const killedLock = join(root, identityLockName(identityOf(killedDb)));
    expect(existsSync(`${killedLock}-journal`)).toBe(true);
    const liveDb = join(dir, "live.sqlite");
    expect((await claimInChild(liveDb, root)).kind).toBe("owned");
    const liveLock = join(root, identityLockName(identityOf(liveDb)));
    // The live holder's journal, made at its BEGIN EXCLUSIVE: P1 says the pruner touches none of a held lock's files (verify-sec N1).
    const liveJournal = `${liveLock}-journal`;
    const liveJournalInode = inodeOf(liveJournal);

    const report = prune(root);

    expect([...report.removed].sort()).toEqual([identityLockName(identityOf(killedDb)), identityLockName(identityOf(released.db))].sort());
    expect(report.held).toEqual([identityLockName(identityOf(liveDb))]);
    for (const gone of [released.lock, killedLock, `${killedLock}-journal`]) expect(existsSync(gone)).toBe(false);
    expect(existsSync(liveLock)).toBe(true);
    expect(inodeOf(liveJournal)).toBe(liveJournalInode);
    const third = createDatabaseOwnershipClaim(() => Database, () => root, { waitBusy: () => {} })(alias(liveDb), { waitMs: 0 });
    expect(third).toEqual({ kind: "owned_elsewhere", lockPath: liveLock });
  });

  it("R2: a claimer that opened a lock file the pruner then removes locks the removed inode, sees the path change, and owns a new file", async () => {
    const dir = scratch();
    const root = join(dir, "root");
    const { db, lock } = unheldLock(dir, root);
    const oldInode = inodeOf(lock);
    // A descriptor of the test keeps the removed inode allocated, so the file the claimer creates next cannot reuse its number.
    const keepOld = openSync(lock, "r");
    let report: LockPruneReport | undefined;
    let attempts = 0;
    const claim = createDatabaseOwnershipClaim(() => Database, () => root, {
      onLockAttempt: (file) => { if (file === lock) attempts += 1; },
      afterLockOpen: (file) => { if (file === lock && !report) report = prune(root); },
    });
    let outcome: DatabaseOwnership;
    try { outcome = claim(db, { waitMs: 0 }); } finally { closeSync(keepOld); }
    expect(report?.removed).toEqual([identityLockName(identityOf(db))]);
    expect(outcome.kind).toBe("owned");
    if (outcome.kind === "owned") held.push(outcome);
    expect(attempts).toBe(2);
    expect(inodeOf(lock)).not.toBe(oldInode);
    // The path names the inode the claimer holds.
    await identityLockRefuses(db, root, lock);
  });

  it("R4: names that are not identity locks, a journal without its lock, a symlink, and a lock with a second link are left alone", () => {
    const dir = scratch();
    const root = join(dir, "root");
    unheldLock(dir, root);
    const legacy = join(root, "%2Ftmp%2Fx%2Fopenrig.sqlite.owner");
    const orphanJournal = join(root, "5-6.owner-journal");
    const symlinked = join(root, "7-8.owner");
    const twoLinks = join(root, "9-10.owner");
    const other = join(root, "foo");
    for (const file of [legacy, orphanJournal, other]) writeFileSync(file, "");
    writeFileSync(join(dir, "target"), "");
    symlinkSync(join(dir, "target"), symlinked);
    writeFileSync(twoLinks, "");
    linkSync(twoLinks, join(dir, "second-link"));

    const report = prune(root);

    for (const file of [legacy, orphanJournal, symlinked, twoLinks, other]) expect(existsSync(file)).toBe(true);
    expect(existsSync(join(dir, "target"))).toBe(true);
    expect(report.removed).toHaveLength(1);
    expect(reasonOf(report, "%2Ftmp%2Fx%2Fopenrig.sqlite.owner")).toBe("not an identity lock name");
    expect(reasonOf(report, "foo")).toBe("not an identity lock name");
    expect(reasonOf(report, "5-6.owner-journal")).toBe("a journal without its lock");
    expect(reasonOf(report, "7-8.owner")).toBe("not a regular file of this user with one link");
    expect(reasonOf(report, "9-10.owner")).toBe("not a regular file of this user with one link");
  });

  it("R5: a candidate removed between the listing and the open is not created again", () => {
    const dir = scratch();
    const root = join(dir, "root");
    const { lock } = unheldLock(dir, root);
    const report = prune(root, {}, { beforeOpen: (file) => { if (file === lock) unlinkSync(lock); } });
    expect(existsSync(lock)).toBe(false);
    expect(report.removed).toEqual([]);
    expect(report.skipped).toHaveLength(1);
    expect(report.skipped[0]?.reason.startsWith("could not be locked")).toBe(true);
  });

  it("R5b: a candidate replaced by another file between its lstat and its lock is left as changed, and the new file stays", () => {
    const dir = scratch();
    const root = join(dir, "root");
    const { lock } = unheldLock(dir, root);
    let replaced: bigint | undefined;
    // A descriptor of the test keeps the old inode allocated, so the replacement cannot reuse its number.
    const keepOld = openSync(lock, "r");
    let report: LockPruneReport;
    try {
      report = prune(root, {}, {
        beforeOpen: (file) => {
          if (file !== lock) return;
          unlinkSync(lock);
          writeFileSync(lock, "");
          replaced = inodeOf(lock);
        },
      });
    } finally { closeSync(keepOld); }
    expect(report.removed).toEqual([]);
    expect(report.skipped).toEqual([{ name: identityLockName(identityOf(join(dir, "db.sqlite"))), reason: "changed while it was being locked" }]);
    expect(existsSync(lock)).toBe(true);
    expect(inodeOf(lock)).toBe(replaced);
  });

  it("R6a: this process's own lock survives a sweep in the same process, and its SQLite lock is not dropped", async () => {
    const dir = scratch();
    const root = join(dir, "root");
    const db = join(dir, "own.sqlite");
    const own = claimHere(db, root);
    const lock = join(root, identityLockName(identityOf(db)));
    prune(root, { held: own.identity ? [own.identity] : [] });
    expect(existsSync(lock)).toBe(true);
    await identityLockRefuses(db, root, lock);
  });

  it("R6b (verify-sec R-3): the identity this process holds is left by its identity lock name, not by the legacy lock path", () => {
    const dir = scratch();
    const root = join(dir, "root");
    const db = join(dir, "own.sqlite");
    const own = claimHere(db, root);
    expect(own.identity).toBeDefined();
    expect(own.lockPath.startsWith(root)).toBe(false);
    const report = prune(root, { held: own.identity ? [own.identity] : [] });
    expect(reasonOf(report, identityLockName(identityOf(db)))).toBe("held by this process");
    expect(report.held).toEqual([]);
  });

  it("R7: after the sweep neither the lock nor its journal exists, and nothing is raised", async () => {
    const dir = scratch();
    const root = join(dir, "root");
    const db = join(dir, "killed.sqlite");
    const holder = await claimInChild(db, root);
    expect(holder.kind).toBe("owned");
    await kill(holder.child);
    const lock = join(root, identityLockName(identityOf(db)));
    expect(existsSync(`${lock}-journal`)).toBe(true);
    const report = prune(root);
    expect(report.removed).toEqual([identityLockName(identityOf(db))]);
    expect(report.skipped).toEqual([]);
    expect(existsSync(lock)).toBe(false);
    expect(existsSync(`${lock}-journal`)).toBe(false);
  });

  it("R8 (F1): a holder that creates the name again between the pruner's unlink and its close keeps its journal and its lock", async () => {
    const dir = scratch();
    const root = join(dir, "root");
    const { db, lock } = unheldLock(dir, root);
    let journalInode: bigint | undefined;
    prune(root, {}, {
      afterUnlink: (file) => {
        if (file !== lock) return;
        holdLockFile(lock);
        journalInode = inodeOf(`${lock}-journal`);
      },
    });
    expect(journalInode).toBeDefined();
    expect(existsSync(`${lock}-journal`)).toBe(true);
    expect(inodeOf(`${lock}-journal`)).toBe(journalInode);
    await identityLockRefuses(db, root, lock);
  });

  it("R10 (F3): a lock younger than the grace is left as fresh, even though nobody holds it", () => {
    const dir = scratch();
    const root = join(dir, "root");
    const { lock } = unheldLock(dir, root);
    const report = prune(root, { graceMs: 60_000 });
    expect(existsSync(lock)).toBe(true);
    expect(report.removed).toEqual([]);
    expect(report.skipped).toEqual([{ name: identityLockName(identityOf(join(dir, "db.sqlite"))), reason: "fresh" }]);
  });

  it("R11 (verify-sec R-1, the documented residual): a claimer that waited on a removed lock may replace a new holder's journal, and the holder still owns", async () => {
    const dir = scratch();
    const root = join(dir, "root");
    const { db, lock } = unheldLock(dir, root);
    let holderJournal: bigint | undefined;
    let report: LockPruneReport | undefined;
    // Claimer B opened the lock file; the pruner removes it and closes; holder C creates the name again and locks it; then B locks the
    // removed inode, finds the path changed, closes, and meets C on its next attempt.
    const claimB = createDatabaseOwnershipClaim(() => Database, () => root, {
      afterLockOpen: (file) => {
        if (file !== lock || report) return;
        report = prune(root);
        holdLockFile(lock);
        holderJournal = inodeOf(`${lock}-journal`);
      },
      waitBusy: () => {},
    });
    const outcome = claimB(db, { waitMs: 0 });
    expect(report?.removed).toEqual([identityLockName(identityOf(db))]);
    expect(holderJournal).toBeDefined();
    expect(outcome).toEqual({ kind: "owned_elsewhere", lockPath: lock });
    // The residual, as the port documents it: C's journal was replaced and then deleted by name.
    const journalNow = existsSync(`${lock}-journal`) ? inodeOf(`${lock}-journal`) : null;
    expect(journalNow).not.toBe(holderJournal);
    // Ownership rests on the lock alone: C still holds it.
    await identityLockRefuses(db, root, lock);
  });
});

describe("lwpv R9 (F3): concurrent sweeps do not exhaust a claimer's attempts", () => {
  async function run(graceMs: number): Promise<Record<string, number>> {
    const dir = scratch();
    const root = join(dir, "root");
    const { db } = unheldLock(dir, root);
    await new Promise((resolve) => setTimeout(resolve, graceMs + 50)); // ages the first lock file past the grace
    const stop = join(dir, "stop");
    const script = `const { createLockPruner } = await import(${JSON.stringify(adapterUrl)});
const { default: Database } = await import("better-sqlite3");
const { existsSync } = await import("node:fs");
const prune = createLockPruner(() => Database, () => ${JSON.stringify(root)});
process.stdout.write("ready\\n");
let sweeps = 0;
while (!existsSync(${JSON.stringify(stop)})) { prune({ held: [], graceMs: ${graceMs} }); sweeps += 1; }
process.stdout.write(sweeps + "\\n");`;
    const pruners = Array.from({ length: 4 }, () => {
      const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: daemonRoot, stdio: ["ignore", "pipe", "pipe"] });
      children.push(child);
      return child;
    });
    await Promise.all(pruners.map(async (child) => {
      child.stdout?.setEncoding("utf8");
      for await (const chunk of child.stdout as AsyncIterable<string>) if (String(chunk).includes("ready")) break;
    }));
    const kinds: Record<string, number> = {};
    const claim = createDatabaseOwnershipClaim(() => Database, () => root);
    for (let i = 0; i < 50; i += 1) {
      const outcome = claim(db, { waitMs: 0 });
      kinds[outcome.kind] = (kinds[outcome.kind] ?? 0) + 1;
      if (outcome.kind === "owned") outcome.release();
      await new Promise((resolve) => setImmediate(resolve));
    }
    writeFileSync(stop, "");
    await Promise.all(pruners.map((child) => once(child, "exit")));
    return kinds;
  }

  it("with the grace (200 ms), a claimer that re-claims one identity 50 times never ends unknown", async () => {
    const off = await run(0);
    console.log(`lwpv R9 grace off: ${JSON.stringify(off)}`);
    const on = await run(200);
    console.log(`lwpv R9 grace 200 ms: ${JSON.stringify(on)}`);
    expect(on["unknown"] ?? 0).toBe(0);
  }, 120_000);
});

describe("lwpv: the daemon's sweep (composition root)", () => {
  it("claimDaemonDatabase returns the identity whose lock it holds, and the sweep leaves exactly that lock", () => {
    const dir = scratch();
    const root = join(dir, "root");
    const db = join(dir, "daemon.sqlite");
    const stale = unheldLock(dir, root, "stale.sqlite");
    const claim = createDatabaseOwnershipClaim(() => Database, () => root);
    const identity = claimDaemonDatabase(db, claim, 0);
    expect(identity).toEqual(identityOf(db));
    const lines: string[] = [];
    const report = sweepOwnershipLocks(identity ? [identity] : [], (opts) => createLockPruner(() => Database, () => root)({ ...opts, graceMs: 0 }), (line) => lines.push(line));
    expect(report?.removed).toEqual([identityLockName(identityOf(stale.db))]);
    expect(reasonOf(must(report), identityLockName(identityOf(db)))).toBe("held by this process");
    expect(lines).toEqual(["[db-owner] lock sweep: removed 1, held by another process 0, left 1 (1 held by this process)"]);
  });

  it("a sweep that fails is logged, and returns null", () => {
    const lines: string[] = [];
    expect(sweepOwnershipLocks([], () => { throw new Error("boom"); }, (line) => lines.push(line))).toBeNull();
    expect(lines).toEqual(["[db-owner] lock sweep failed, nothing changed after the failure: boom"]);
  });
});
