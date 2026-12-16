// workspaces-s4jl: rig destroy moves or removes a database only while it holds that database's ownership lock, the lock every daemon of
// this version holds for its life. Each holder here is a second process running the daemon's real adapter (or, for a daemon from before
// the lock, a bare SQLite connection), so the locks are real fcntl locks between processes.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as helpers from "../src/destroy-helpers.js";
import { buildDestroyPlan, executeDestroy, type DestroyDeps, type DestroyScope } from "../src/destroy-helpers.js";
import { must } from "./helpers/must.js";

const adapterUrl = pathToFileURL(fileURLToPath(new URL("../../daemon/src/adapters/sqlite-database-ownership.ts", import.meta.url))).href;
const cliRoot = fileURLToPath(new URL("..", import.meta.url));

const roots: string[] = [];
const children: ChildProcess[] = [];
let ownershipRoot: string;
let testClaim: ReturnType<typeof helpers.createClaimDatabaseWithoutWaiting>;
beforeEach(() => {
  ownershipRoot = mkdtempSync(join(tmpdir(), "s4jl-destroy-owner-"));
  roots.push(ownershipRoot);
  testClaim = helpers.createClaimDatabaseWithoutWaiting(() => ownershipRoot);
});

afterEach(async () => {
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A database with one table, closed again: nothing holds it until a row says so. */
function layout(inside: boolean): { stateRoot: string; dbPath: string } {
  const root = mkdtempSync(join(tmpdir(), "s4jl-destroy-"));
  roots.push(root);
  const stateRoot = join(root, "state");
  mkdirSync(stateRoot);
  const dbPath = join(inside ? stateRoot : join(root, "elsewhere"), "openrig.sqlite");
  mkdirSync(join(dbPath, ".."), { recursive: true });
  const db = new Database(dbPath);
  db.exec("CREATE TABLE data (id INTEGER)");
  db.close();
  return { stateRoot, dbPath };
}

/**
 * A second process that starts the way a daemon does: it claims the database's ownership lock (waiting up to `waitMs`) and only then
 * opens the database. It writes `marker` just before it claims, and prints what it got and when. A build with no ownership lock has no
 * claim to make, so it opens the database at once.
 */
function startDaemonLike(dbPath: string, waitMs: number, marker?: string, forceCollect = false): { child: ChildProcess; outcome: Promise<{ kind: string; at: number }> } {
  const script = `let claim = null;
try { const { createDatabaseOwnershipClaim } = await import(${JSON.stringify(adapterUrl)}); const { default: Database } = await import("better-sqlite3"); claim = createDatabaseOwnershipClaim(() => Database, () => ${JSON.stringify(ownershipRoot)}); } catch {}
const { writeFileSync } = await import("node:fs");
${marker ? `writeFileSync(${JSON.stringify(marker)}, "");` : ""}
const heldClaim = claim ? claim(${JSON.stringify(dbPath)}, { waitMs: ${String(waitMs)} }) : null;
const kind = heldClaim ? heldClaim.kind : "no-lock";
let openedDb = null;
if (kind === "owned" || kind === "no-lock") {
  const { default: Database } = await import("better-sqlite3");
  openedDb = new Database(${JSON.stringify(dbPath)});
  openedDb.prepare("SELECT 1").get();
}
process.stdout.write(JSON.stringify({ kind, at: Date.now() }) + "\\n");
${forceCollect ? `process.stdin.on("data", async () => { for (let i = 0; i < 20; i += 1) { await new Promise(r => setImmediate(r)); global.gc(); } process.stdout.write("collected\\n"); });` : ""}
// Keep both the ownership claim and database connection reachable until this child releases them.
process.stdin.on("end", () => { openedDb?.close(); if (heldClaim?.kind === "owned") heldClaim.release(); });
process.stdin.resume();
setInterval(() => {}, 1 << 30);`;
  const child = spawn(process.execPath, [...(forceCollect ? ["--expose-gc"] : []), "--import", "tsx", "--input-type=module", "-e", script], { cwd: cliRoot, stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const outcome: Promise<{ kind: string; at: number }> = new Promise((resolve, reject) => {
    child.stdout.once("data", (chunk) => { resolve(JSON.parse(String(chunk).trim()) as { kind: string; at: number }); });
    child.once("exit", (code) => { reject(new Error(`daemon-like child exited (${code !== null ? String(code) : "null"}) before answering: ${stderr}`)); });
  });
  return { child, outcome };
}

/** Sleeps this thread (destroy's moves are synchronous), while other processes run. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** A daemon from before the ownership lock: it holds the database open and takes no lock. */
async function oldDaemonHolding(dbPath: string, forceCollect = false): Promise<ChildProcess> {
  const script = `const { default: Database } = await import("better-sqlite3"); const db = new Database(${JSON.stringify(dbPath)});
db.prepare("SELECT 1").get(); process.stdout.write("ready\\n"); ${forceCollect ? `process.stdin.on("data", async () => { for (let i = 0; i < 20; i += 1) { await new Promise(r => setImmediate(r)); global.gc(); } process.stdout.write("collected\\n"); });` : ""} process.stdin.on("end", () => db.close()); process.stdin.resume(); setInterval(() => {}, 1 << 30);`;
  const child = spawn(process.execPath, [...(forceCollect ? ["--expose-gc"] : []), "--input-type=module", "-e", script], { cwd: cliRoot, stdio: ["pipe", "pipe", "inherit"] });
  children.push(child);
  const chunk: unknown = (await once(child.stdout, "data"))[0];
  expect(String(chunk)).toContain("ready");
  return child;
}

function deps(overrides: Partial<DestroyDeps> = {}): DestroyDeps {
  return {
    stopDaemon: vi.fn(() => Promise.resolve()), inspectListener: vi.fn(() => Promise.resolve({ kind: "unreachable" as const })),
    findListeningPid: () => null, killProcess: () => { /* noop */ }, exists: existsSync,
    renamePath: renameSync, removePath: (p) => { rmSync(p, { recursive: true, force: true }); },
    mkdirp: (p) => { mkdirSync(p, { recursive: true }); }, listManagedTmuxSessions: () => [],
    listManagedHcSeats: () => ["seat-a@demo"], killHcSeat: vi.fn(() => Promise.resolve("killed" as const)), sleep: () => Promise.resolve(),
    now: () => new Date("2031-05-06T07:08:09Z"),
    claimDatabase: testClaim, findOpenFileHolders: helpers.findOpenFileHoldersWithLsof,
    ...overrides,
  };
}

function plan(scope: DestroyScope, backup: boolean, l: { stateRoot: string; dbPath: string }, d: DestroyDeps) {
  return buildDestroyPlan(scope, backup, { stateRoot: l.stateRoot, dbPath: l.dbPath, transcriptsPath: join(l.stateRoot, "transcripts"), daemonHost: "", daemonPort: 0, noDaemon: "test home" }, d);
}

describe("workspaces-s4jl: a daemon that starts while destroy moves its database", () => {
  it.each([[true, true], [true, false], [false, true], [false, false]])(
    "waits for destroy to finish instead of opening the database about to move (inside=%s, backup=%s)",
    async (inside, backup) => {
      const l = layout(inside);
      const marker = join(must(roots[roots.length - 1], "latest root"), "claiming");
      const daemonState: { starting: ReturnType<typeof startDaemonLike> | null } = { starting: null };
      let movedAt = 0;
      // After destroy's checks and before its first move, a daemon starts and begins its claim; the move then runs for real.
      const startDaemonThen = (move: () => void) => {
        if (!daemonState.starting) {
          daemonState.starting = startDaemonLike(l.dbPath, 20_000, marker);
          for (let waited = 0; !existsSync(marker) && waited < 15_000; waited += 20) sleepSync(20);
          expect(existsSync(marker)).toBe(true);
          sleepSync(300);
        }
        move();
        movedAt = Date.now();
      };
      const d = deps({
        renamePath: (from, to) => { startDaemonThen(() => { renameSync(from, to); }); },
        removePath: (path) => { startDaemonThen(() => { rmSync(path, { recursive: true, force: true }); }); },
      });
      const result = await executeDestroy(plan("state", backup, l, d), d);
      const destroyedAt = Date.now();
      expect(movedAt).toBeGreaterThan(0);
      const started = await must(daemonState.starting, "starting daemon handle").outcome;
      // It got the lock, and only once destroy had let it go: it never opened the database that was moved.
      expect(started.kind).toBe("owned");
      expect(started.at).toBeGreaterThanOrEqual(destroyedAt - 5);
      expect(result.databaseRefused).toBeNull();
      // It holds the lock file now at the path, not one destroy moved or removed: the next destroy sees it.
      expect(testClaim(l.dbPath).kind).toBe("owned_elsewhere");
    },
    60_000,
  );
});

describe("workspaces-s4jl: destroy leaves a database another process owns or holds in place", () => {
  it.each([true, false])("a lock held by another OpenRig process: nothing is ended, moved or removed, and its pid is named (backup=%s)", async (backup) => {
    const l = layout(false);
    const holder = startDaemonLike(l.dbPath, 0);
    expect((await holder.outcome).kind).toBe("owned");
    const d = deps();
    const result = await executeDestroy(plan("all", backup, l, d), d);
    expect(existsSync(l.dbPath)).toBe(true);
    expect(result.stateRecreated).toBe(false);
    expect(result.backupPaths).toEqual([]);
    expect(d.killHcSeat).not.toHaveBeenCalled();
    const holderPid = holder.child.pid;
    if (holderPid === undefined) throw new Error("expected holder child pid");
    expect(result.databaseRefused).toBe(
      `The database ${l.dbPath} was left in place because another OpenRig process (pid ${String(holderPid)}) owns it: it holds the ownership lock ${l.dbPath}.owner. `
      + "Nothing was moved or removed. Stop the daemon that uses this database, then repeat.",
    );
    expect(result.warnings).toContain(result.databaseRefused);
  });

  it("a lock that cannot be checked leaves the database in place too", async () => {
    const l = layout(true);
    mkdirSync(`${l.dbPath}.owner`);
    const d = deps();
    const result = await executeDestroy(plan("state", false, l, d), d);
    expect(existsSync(l.dbPath)).toBe(true);
    expect(result.databaseRefused).toMatch(new RegExp(`^The database ${l.dbPath} was left in place because its ownership lock ${l.dbPath}\\.owner could not be checked \\(`));
  });

  it.each([true, false])("a daemon from before the lock, holding the database open, is named by lsof and refused; the lock is let go (backup=%s)", async (backup) => {
    const l = layout(false);
    const old = await oldDaemonHolding(l.dbPath);
    const d = deps();
    const result = await executeDestroy(plan("all", backup, l, d), d);
    expect(existsSync(l.dbPath)).toBe(true);
    expect(d.killHcSeat).not.toHaveBeenCalled();
    const oldPid = old.pid;
    if (oldPid === undefined) throw new Error("expected old daemon pid");
    expect(result.databaseRefused).toBe(
      `The database ${l.dbPath} was left in place because it is open in process ${String(oldPid)} (a daemon from before the ownership lock, or another program). `
      + "Nothing was moved or removed. Stop that process, then repeat.",
    );
    expect(testClaim(l.dbPath).kind).toBe("owned");
  });

  it("residual, pinned: with lsof unavailable, a daemon from before the lock is not seen; destroy says its lock was the only check", async () => {
    const l = layout(false);
    await oldDaemonHolding(l.dbPath);
    const d = deps({ findOpenFileHolders: () => ({ kind: "unavailable", reason: "spawnSync lsof ENOENT" }) });
    const result = await executeDestroy(plan("state", false, l, d), d);
    expect(result.databaseRefused).toBeNull();
    expect(result.warnings).toContain(`Could not list the processes holding ${l.dbPath} open (spawnSync lsof ENOENT); its ownership lock was the only check.`);
    expect(existsSync(l.dbPath)).toBe(false);
  });
});

describe("workspaces-xkce: fixture holders survive garbage collection", () => {
  it("keeps the daemon-like ownership claim for the child lifetime", async () => {
    const l = layout(false);
    const holder = startDaemonLike(l.dbPath, 0, undefined, true);
    expect((await holder.outcome).kind).toBe("owned");
    if (!holder.child.stdin || !holder.child.stdout) throw new Error("child pipes unavailable");
    const collected = once(holder.child.stdout, "data");
    holder.child.stdin.write("collect\n");
    expect(String((await collected)[0])).toContain("collected");
    const result = testClaim(l.dbPath);
    if (result.kind === "owned") result.release();
    expect(result.kind).toBe("owned_elsewhere");
  });
  it("keeps the older daemon database open for the child lifetime", async () => {
    const l = layout(false);
    const child = await oldDaemonHolding(l.dbPath, true);
    if (!child.stdin || !child.stdout || !child.pid) throw new Error("child pipes or pid unavailable");
    expect(helpers.findOpenFileHoldersWithLsof([l.dbPath])).toEqual({ kind: "found", pids: [child.pid] });
    const collected = once(child.stdout, "data");
    child.stdin.write("collect\n");
    expect(String((await collected)[0])).toContain("collected");
    expect(helpers.findOpenFileHoldersWithLsof([l.dbPath])).toEqual({ kind: "found", pids: [child.pid] });
  });
});

describe("workspaces-s4jl: destroy's own hold of the lock", () => {
  it("never waits for a lock another process holds: it refuses at once (review N1)", async () => {
    const l = layout(false);
    const holder = startDaemonLike(l.dbPath, 0);
    expect((await holder.outcome).kind).toBe("owned");
    // Warm first: the CLI loads its SQLite binding on the first claim, and that load is not the wait being pinned.
    const free = layout(false);
    const warm = testClaim(free.dbPath);
    expect(warm.kind).toBe("owned");
    if (warm.kind === "owned") warm.release();
    const started = Date.now();
    expect(testClaim(l.dbPath).kind).toBe("owned_elsewhere");
    // A claim with any wait blocks until its timeout (the review's S13 mutant waits 3 s); 2.5 s leaves room for a loaded host.
    expect(Date.now() - started).toBeLessThan(2_500);
  });

  it("is released when destroy finishes, and the lock file of an external database stays at its path", async () => {
    const l = layout(false);
    const d = deps();
    const result = await executeDestroy(plan("state", true, l, d), d);
    expect(result.databaseRefused).toBeNull();
    expect(result.backupPaths.some((path) => path.startsWith(`${l.dbPath}.backup-`))).toBe(true);
    expect(existsSync(l.dbPath)).toBe(false);
    expect(existsSync(`${l.dbPath}.owner`)).toBe(true);
    expect(testClaim(l.dbPath).kind).toBe("owned");
  });

  it("is released when a move throws", async () => {
    const l = layout(false);
    const d = deps({ renamePath: () => { throw new Error("EXDEV: cross-device move"); } });
    await expect(executeDestroy(plan("state", true, l, d), d)).rejects.toThrow("EXDEV");
    expect(testClaim(l.dbPath).kind).toBe("owned");
  });

  it("is not taken when there is no database: nothing to claim, no lock file made", async () => {
    const root = mkdtempSync(join(tmpdir(), "s4jl-destroy-"));
    roots.push(root);
    const stateRoot = join(root, "state");
    mkdirSync(stateRoot);
    const dbPath = join(root, "elsewhere", "openrig.sqlite");
    const claimDatabase = vi.fn(testClaim);
    const d = deps({ claimDatabase });
    const result = await executeDestroy(plan("state", false, { stateRoot, dbPath }, d), d);
    expect(result.stateRecreated).toBe(true);
    expect(claimDatabase).not.toHaveBeenCalled();
    expect(existsSync(`${dbPath}.owner`)).toBe(false);
  });
});

describe("workspaces-s4jl: lsof as the second check", () => {
  it("reads the pids holding a file, and nobody for a file nobody holds", async () => {
    const l = layout(false);
    expect(helpers.findOpenFileHoldersWithLsof([l.dbPath])).toEqual({ kind: "found", pids: [] });
    const old = await oldDaemonHolding(l.dbPath);
    expect(helpers.findOpenFileHoldersWithLsof([l.dbPath, `${l.dbPath}-wal`].filter(existsSync))).toEqual({ kind: "found", pids: [old.pid] });
  });
});
