// workspaces-s4jl: the database-ownership lock. A daemon holds `<db>.owner` exclusively for its life; anything that would move or remove
// the database claims the same lock first. These rows drive the real adapter, with a second process where the question is another process.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { fixtureNumberText } from "./helpers/fixture-number-text.js";
import { once } from "node:events";
import fs, { chmodSync, existsSync, linkSync, readFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { createDatabaseOwnershipClaim } from "../src/adapters/sqlite-database-ownership.js";
import { claimDaemonDatabase } from "../src/daemon-database-claim.js";
import { DATABASE_OWNER_LOCK_SIDECARS, databaseOwnerLockPath, type DatabaseOwnership } from "../src/domain/database-ownership.js";
import { securePrivateDb } from "../src/domain/instance-privacy.js";
import { nodeInstancePrivacy } from "../src/adapters/instance-privacy-fs.js";
import * as surface from "../src/database-ownership-surface.js";

const adapterUrl = pathToFileURL(fileURLToPath(new URL("../src/adapters/sqlite-database-ownership.ts", import.meta.url))).href;
const productionClaimUrl = pathToFileURL(fileURLToPath(new URL("../src/daemon-database-claim.ts", import.meta.url))).href;
const daemonRoot = fileURLToPath(new URL("..", import.meta.url));

const roots: string[] = [];
const children: ChildProcess[] = [];
const held: Extract<DatabaseOwnership, { kind: "owned" }>[] = [];
let ownershipRoot: string | undefined;
function testOwnershipRoot(): string {
  if (!ownershipRoot) { ownershipRoot = mkdtempSync(join(tmpdir(), "s4jl-owner-root-")); roots.push(ownershipRoot); }
  return ownershipRoot;
}
const claimDatabaseOwnership = createDatabaseOwnershipClaim(() => Database, testOwnershipRoot);

afterEach(async () => {
  for (const ownership of held.splice(0)) ownership.release();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
  }
  ownershipRoot = undefined;
});

// Daemon claims retain file identities for the process lifetime. Keep the files
// until this file finishes so a later row cannot inherit an earlier inode.
afterAll(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function scratchDb(): string {
  const root = mkdtempSync(join(tmpdir(), "s4jl-own-"));
  roots.push(root);
  return join(root, "openrig.sqlite");
}

function owned(ownership: DatabaseOwnership): Extract<DatabaseOwnership, { kind: "owned" }> {
  expect(ownership.kind).toBe("owned");
  if (ownership.kind !== "owned") throw new Error("not owned");
  held.push(ownership);
  return ownership;
}

/** A second process that runs the real adapter: it claims, prints the outcome's kind, and keeps what it holds until it is killed. */
/** With `production`, the child uses the daemon's own wiring, whose identity root is the default one (from the account database). */
function claimInChild(dbPath: string, waitMs: number, marker?: string, forceCollect = false, environment: NodeJS.ProcessEnv = {}, production = false): { child: ChildProcess; kind: Promise<string> } {
  const claimSetup = production
    ? `const { claimDatabaseOwnership } = await import(${JSON.stringify(productionClaimUrl)});`
    : `const { createDatabaseOwnershipClaim } = await import(${JSON.stringify(adapterUrl)});
const { default: Database } = await import("better-sqlite3");
const claimDatabaseOwnership = createDatabaseOwnershipClaim(() => Database, () => ${JSON.stringify(testOwnershipRoot())});`;
  const script = `${claimSetup}
${marker ? `(await import("node:fs")).writeFileSync(${JSON.stringify(marker)}, "");` : ""}
const outcome = claimDatabaseOwnership(${JSON.stringify(dbPath)}, { waitMs: ${String(waitMs)} });
process.stdout.write(outcome.kind + "\\n");
${forceCollect ? `process.stdin.on("data", async () => { for (let i = 0; i < 20; i += 1) { await new Promise(r => setImmediate(r)); global.gc(); } process.stdout.write("collected\\n"); });` : ""}
// The outcome owns the SQLite connection. Keep it reachable until this child releases it; otherwise GC can silently drop the lock.
process.stdin.on("end", () => { if (outcome.kind === "owned") outcome.release(); process.stdout.write("released\\n"); });
process.stdin.resume();
setInterval(() => {}, 1 << 30);`;
  const child = spawn(process.execPath, [...(forceCollect ? ["--expose-gc"] : []), "--import", "tsx", "--input-type=module", "-e", script], { cwd: daemonRoot, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, ...environment } });
  children.push(child);
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const kind: Promise<string> = new Promise((resolve, reject) => {
    child.stdout.once("data", (chunk) => { resolve(String(chunk).trim()); });
    child.once("exit", (code) => { reject(new Error(`claiming child exited (${fixtureNumberText(code)}) before answering: ${stderr}`)); });
  });
  return { child, kind };
}

async function kill(child: ChildProcess): Promise<void> {
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

describe("workspaces-s4jl: the database-ownership lock", () => {
  it.each(["symlink", "hard link"])("refuses a second process claiming the same database via a %s", async (kind) => {
    const dbPath = scratchDb();
    writeFileSync(dbPath, "");
    const alias = `${dbPath}.alias`;
    if (kind === "symlink") symlinkSync(dbPath, alias);
    else linkSync(dbPath, alias);
    const holder = claimInChild(dbPath, 0);
    expect(await holder.kind).toBe("owned");
    const second = claimDatabaseOwnership(alias, { waitMs: 0 });
    if (second.kind === "owned") second.release();
    expect(second.kind).toBe("owned_elsewhere");
  });
  it("refuses the same database via a relative spelling", async () => {
    const dbPath = scratchDb();
    writeFileSync(dbPath, "");
    const holder = claimInChild(dbPath, 0);
    expect(await holder.kind).toBe("owned");
    const result = claimDatabaseOwnership(relative(process.cwd(), dbPath), { waitMs: 0 });
    if (result.kind === "owned") result.release();
    expect(result.kind).toBe("owned_elsewhere");
  });
  it("coordinates different HOME and OPENRIG_HOME values through the shared identity root", async () => {
    const dbPath = scratchDb();
    writeFileSync(dbPath, "");
    const dir = join(dbPath, "..");
    const first = claimInChild(dbPath, 0, undefined, false, { HOME: join(dir, "home-a"), OPENRIG_HOME: join(dir, "rig-a") });
    expect(await first.kind).toBe("owned");
    const alias = `${dbPath}.hardlink`;
    linkSync(dbPath, alias);
    const second = claimInChild(alias, 0, undefined, false, { HOME: join(dir, "home-b"), OPENRIG_HOME: join(dir, "rig-b") });
    expect(await second.kind).toBe("owned_elsewhere");
  });
  // ipzz N1 (verify-sec): the default identity root comes from the account database, never $HOME. Two processes with the daemon's own
  // wiring and different HOME values reach one database through a hard link (so no legacy lock is shared): only a shared identity root
  // can refuse the second. A root taken from $HOME gives each its own root, and two owners.
  it("refuses a second process with another HOME at the default identity root (the root is not taken from $HOME)", async () => {
    const dbPath = scratchDb();
    writeFileSync(dbPath, "");
    const dir = join(dbPath, "..");
    const first = claimInChild(dbPath, 0, undefined, false, { HOME: join(dir, "home-a") }, true);
    expect(await first.kind).toBe("owned");
    const alias = `${dbPath}.hardlink`;
    linkSync(dbPath, alias);
    const second = claimInChild(alias, 0, undefined, false, { HOME: join(dir, "home-b") }, true);
    expect(await second.kind).toBe("owned_elsewhere");
    expect(existsSync(join(dir, "home-a")) || existsSync(join(dir, "home-b")), "no root was made under either HOME").toBe(false);
  }, 30_000);
  it("takes a directory-symlink spelling's shared legacy lock only once", () => {
    const dbPath = scratchDb();
    writeFileSync(dbPath, "");
    const root = join(dbPath, "..");
    const parent = join(root, "actual");
    mkdirSync(parent);
    const target = join(parent, "db.sqlite");
    writeFileSync(target, "");
    const linked = join(root, "link");
    symlinkSync(parent, linked);
    const claim = claimDatabaseOwnership(join(linked, "db.sqlite"), { waitMs: 0 });
    if (claim.kind === "owned") claim.release();
    expect(claim.kind).toBe("owned");
  });
  it("honours an old canonical lock holder when the new claimant uses a database symlink", () => {
    const dbPath = scratchDb();
    writeFileSync(dbPath, "");
    const alias = `${dbPath}.alias`;
    symlinkSync(dbPath, alias);
    const old = new Database(`${dbPath}.owner`);
    try {
      old.pragma("locking_mode = EXCLUSIVE");
      old.exec("BEGIN EXCLUSIVE");
      const result = claimDatabaseOwnership(alias, { waitMs: 0 });
      if (result.kind === "owned") result.release();
      expect(result.kind).toBe("owned_elsewhere");
    } finally { old.close(); }
  });
  it("takes canonical, alias, then identity locks against one shared deadline", () => {
    const dbPath = scratchDb();
    writeFileSync(dbPath, "");
    const alias = `${dbPath}.alias`;
    symlinkSync(dbPath, alias);
    let now = 1_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    const observed: { file: string; timeout: number }[] = [];
    try {
      const claim = createDatabaseOwnershipClaim(() => Database, testOwnershipRoot, { onLockAttempt: (file, timeout) => {
        observed.push({ file, timeout });
        now += 30;
      } });
      const result = claim(alias, { waitMs: 100 });
      if (result.kind === "owned") result.release();
      expect(result.kind).toBe("owned");
      const identity = statSync(dbPath, { bigint: true });
      expect(observed).toEqual([
        { file: `${dbPath}.owner`, timeout: 100 },
        { file: `${alias}.owner`, timeout: 70 },
        { file: join(testOwnershipRoot(), `${identity.dev.toString()}-${identity.ino.toString()}.owner`), timeout: 40 },
      ]);
    } finally { clock.mockRestore(); }
  });
  it("creates a missing daemon database before another start can claim it", () => {
    const dbPath = scratchDb();
    let contender = "not run";
    const script = `const { createDatabaseOwnershipClaim } = await import(${JSON.stringify(adapterUrl)});
const { default: Database } = await import("better-sqlite3");
const claim = createDatabaseOwnershipClaim(() => Database, () => ${JSON.stringify(testOwnershipRoot())});
const result = claim(${JSON.stringify(dbPath)}, { waitMs: 0, createIfMissing: true });
process.stdout.write(result.kind); if (result.kind === "owned") result.release();`;
    const claim = createDatabaseOwnershipClaim(() => Database, testOwnershipRoot, { afterIdentity: () => {
      expect(existsSync(dbPath)).toBe(true);
      const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: daemonRoot, encoding: "utf8", timeout: 20_000 });
      expect(child.status, child.stderr).toBe(0);
      contender = child.stdout;
    } });
    const first = claim(dbPath, { waitMs: 0, createIfMissing: true });
    if (first.kind === "owned") first.release();
    expect(first.kind).toBe("owned");
    expect(contender).toBe("owned_elsewhere");
  }, 30_000);
  // ipzz N2 (verify-sec): a database the claim creates is created 0600. The child sets umask 022, so a 0644 create reads as 0644.
  it("creates a missing database 0600, whatever the umask lets through", () => {
    const dbPath = scratchDb();
    const script = `process.umask(0o022);
const { createDatabaseOwnershipClaim } = await import(${JSON.stringify(adapterUrl)});
const { default: Database } = await import("better-sqlite3");
const claim = createDatabaseOwnershipClaim(() => Database, () => ${JSON.stringify(testOwnershipRoot())});
const result = claim(${JSON.stringify(dbPath)}, { waitMs: 0, createIfMissing: true });
process.stdout.write(result.kind + " " + ((await import("node:fs")).statSync(${JSON.stringify(dbPath)}).mode & 0o777).toString(8));
if (result.kind === "owned") result.release();`;
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: daemonRoot, encoding: "utf8", timeout: 20_000 });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout).toBe("owned 600");
  }, 30_000);
  it("retries when the database changes after its identity was observed", () => {
    const dbPath = scratchDb();
    writeFileSync(dbPath, "first");
    let swapped = false;
    const claim = createDatabaseOwnershipClaim(() => Database, testOwnershipRoot, { afterIdentity: () => {
      if (swapped) return;
      swapped = true;
      renameSync(dbPath, `${dbPath}.old`);
      writeFileSync(dbPath, "second");
    } });
    const current = claim(dbPath, { waitMs: 0 });
    expect(current.kind).toBe("owned");
    if (current.kind !== "owned") throw new Error("current database was not claimed");
    const st = statSync(dbPath, { bigint: true });
    expect(current.identity).toEqual({ device: st.dev, inode: st.ino });
    const old = claimDatabaseOwnership(`${dbPath}.old`, { waitMs: 0 });
    if (old.kind === "owned") old.release();
    current.release();
    expect(old.kind, "the abandoned identity claim was released").toBe("owned");
  });
  it("never opens an existing database while finding its identity", () => {
    const dbPath = scratchDb();
    writeFileSync(dbPath, "");
    const open = vi.spyOn(fs, "openSync");
    try {
      const claim = claimDatabaseOwnership(dbPath, { waitMs: 0 });
      if (claim.kind === "owned") claim.release();
      expect(claim.kind).toBe("owned");
      expect(open.mock.calls.some(([file]) => file === dbPath)).toBe(false);
      expect(open.mock.calls.some(([file]) => file === `${dbPath}.owner`)).toBe(true);
    } finally { open.mockRestore(); }
  });
  it("refuses an unsafe identity-lock root, and accepts a private directory", () => {
    const dbPath = scratchDb();
    writeFileSync(dbPath, "");
    const root = testOwnershipRoot();
    chmodSync(root, 0o770);
    expect(claimDatabaseOwnership(dbPath, { waitMs: 0 }).kind).toBe("unknown");
    chmodSync(root, 0o700);
    const safe = claimDatabaseOwnership(dbPath, { waitMs: 0 });
    if (safe.kind === "owned") safe.release();
    expect(safe.kind).toBe("owned");
    // The link lives inside this row's own scratch directory (already cleaned by afterEach), never beside the root.
    const alias = join(dbPath, "..", "root-link");
    symlinkSync(root, alias);
    const linkedRoot = createDatabaseOwnershipClaim(() => Database, () => alias);
    expect(linkedRoot(dbPath, { waitMs: 0 }).kind).toBe("unknown");
  });
  it("is held against another process, and a second claim in the holder's own process is refused too", async () => {
    const dbPath = scratchDb();
    owned(claimDatabaseOwnership(dbPath, { waitMs: 0 }));
    expect(claimDatabaseOwnership(dbPath, { waitMs: 0 }).kind).toBe("owned_elsewhere");
    const { kind } = claimInChild(dbPath, 0);
    expect(await kind).toBe("owned_elsewhere");
  });

  it("keeps a child-owned lock after garbage collection until the child exits", async () => {
    const dbPath = scratchDb();
    const holder = claimInChild(dbPath, 0, undefined, true);
    expect(await holder.kind).toBe("owned");
    if (!holder.child.stdin || !holder.child.stdout) throw new Error("child pipes unavailable");
    const collected = once(holder.child.stdout, "data");
    holder.child.stdin.write("collect\n");
    expect(String((await collected)[0])).toContain("collected");
    const second = claimDatabaseOwnership(dbPath, { waitMs: 0 });
    if (second.kind === "owned") second.release();
    expect(second.kind, "a live child must retain its ownership lock after garbage collection").toBe("owned_elsewhere");
    const released = once(holder.child.stdout, "data");
    holder.child.stdin.end();
    expect(String((await released)[0])).toContain("released");
    const afterRelease = claimDatabaseOwnership(dbPath, { waitMs: 0 });
    if (afterRelease.kind === "owned") afterRelease.release();
    expect(afterRelease.kind, "the child releases its lock when its input closes").toBe("owned");
  });

  it("is free again after release, and after the holding process is killed", async () => {
    const dbPath = scratchDb();
    const first = owned(claimDatabaseOwnership(dbPath, { waitMs: 0 }));
    first.release();
    first.release();
    const { child, kind } = claimInChild(dbPath, 0);
    expect(await kind).toBe("owned");
    expect(claimDatabaseOwnership(dbPath, { waitMs: 0 }).kind).toBe("owned_elsewhere");
    await kill(child);
    owned(claimDatabaseOwnership(dbPath, { waitMs: 0 }));
  });

  it("waits up to waitMs for a holder: a holder that goes within the wait is replaced, one that stays past it is reported", async () => {
    const dbPath = scratchDb();
    const holder = claimInChild(dbPath, 0);
    expect(await holder.kind).toBe("owned");
    const started = Date.now();
    expect(claimDatabaseOwnership(dbPath, { waitMs: 300 }).kind).toBe("owned_elsewhere");
    expect(Date.now() - started).toBeGreaterThanOrEqual(250);
    const waiter = claimInChild(dbPath, 20_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    await kill(holder.child);
    expect(await waiter.kind).toBe("owned");
  });

  it("a lock file removed and recreated while a claim waits is not the lock the claim ends up holding", async () => {
    const dbPath = scratchDb();
    const lockPath = databaseOwnerLockPath(dbPath);
    const holder = claimInChild(dbPath, 0);
    expect(await holder.kind).toBe("owned");
    // The waiter must already have opened the old file and be waiting on it: it writes the marker just before it claims.
    const marker = `${dbPath}.claiming`;
    const waiter = claimInChild(dbPath, 20_000, marker);
    for (let waited = 0; !existsSync(marker) && waited < 15_000; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
    expect(existsSync(marker)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 300));
    unlinkSync(lockPath);
    writeFileSync(lockPath, "", { mode: 0o600 });
    await kill(holder.child);
    expect(await waiter.kind).toBe("owned");
    // The waiter holds the file now at the path, not the unlinked one it first opened.
    expect(claimDatabaseOwnership(dbPath, { waitMs: 0 }).kind).toBe("owned_elsewhere");
  });

  it("fails closed on a lock file it cannot trust: a symlink, a directory, and a file that is not a lock database", () => {
    const linked = scratchDb();
    const target = `${linked}.elsewhere`;
    writeFileSync(target, "");
    symlinkSync(target, databaseOwnerLockPath(linked));
    expect(claimDatabaseOwnership(linked, { waitMs: 0 }).kind).toBe("unknown");

    const directory = scratchDb();
    mkdirSync(databaseOwnerLockPath(directory));
    expect(claimDatabaseOwnership(directory, { waitMs: 0 }).kind).toBe("unknown");

    const garbage = scratchDb();
    writeFileSync(databaseOwnerLockPath(garbage), "this is not an SQLite database, and it is longer than one header".repeat(20));
    const outcome = claimDatabaseOwnership(garbage, { waitMs: 0 });
    expect(outcome.kind).toBe("unknown");
  });

  it("creates the lock file 0600 beside the database, and no file in the database's own name", () => {
    const dbPath = scratchDb();
    const ownership = owned(claimDatabaseOwnership(dbPath, { waitMs: 0 }));
    expect(ownership.lockPath).toBe(`${dbPath}.owner`);
    expect(statSync(ownership.lockPath).mode & 0o777).toBe(0o600);
    expect(existsSync(dbPath)).toBe(false);
  });
});

describe("workspaces-s4jl: the daemon claims its database before it opens it", () => {
  let firstClaimedPath: string | undefined;
  it("refuses to start when another process owns the database, naming the lock and what to do", async () => {
    const dbPath = scratchDb();
    const holder = claimInChild(dbPath, 0);
    expect(await holder.kind).toBe("owned");
    expect(() => claimDaemonDatabase(dbPath, claimDatabaseOwnership, 200)).toThrow(
      `OpenRig daemon not started: the database ${dbPath} is not this daemon's to open, because another OpenRig process holds its ownership lock ${dbPath}.owner (waited 0.2 s).`,
    );
  });

  it("refuses to start when the lock cannot be checked", () => {
    const dbPath = scratchDb();
    mkdirSync(databaseOwnerLockPath(dbPath));
    expect(() => claimDaemonDatabase(dbPath, claimDatabaseOwnership, 0)).toThrow(/its ownership lock .*\.owner could not be checked: /);
  });

  it("holds the claim for the life of the process, keeps it on a second start, and never claims an in-memory database", async () => {
    const dbPath = scratchDb();
    firstClaimedPath = dbPath;
    const claims: string[] = [];
    const counting = (path: string, opts: { waitMs: number }) => { claims.push(path); return claimDatabaseOwnership(path, opts); };
    claimDaemonDatabase(dbPath, counting, 0);
    claimDaemonDatabase(dbPath, counting, 0);
    claimDaemonDatabase(":memory:", counting, 0);
    expect(claims).toEqual([dbPath]);
    const { kind } = claimInChild(dbPath, 0);
    expect(await kind).toBe("owned_elsewhere");
  });
  it("a second in-process start through a hard link reuses the already held identity", () => {
    if (firstClaimedPath !== undefined) {
      expect(existsSync(firstClaimedPath), "an earlier retained claim must still name its original file").toBe(true);
    }
    const dbPath = scratchDb();
    writeFileSync(dbPath, "");
    const alias = `${dbPath}.hardlink`;
    linkSync(dbPath, alias);
    const calls: string[] = [];
    const counting = (file: string, opts: { waitMs: number; createIfMissing?: boolean }) => { calls.push(file); return claimDatabaseOwnership(file, opts); };
    claimDaemonDatabase(dbPath, counting, 0);
    claimDaemonDatabase(alias, counting, 0);
    expect(calls).toEqual([dbPath]);
  });
});

describe("workspaces-s4jl: the lock files are the database's own files to instance privacy", () => {
  it("lists the lock and its journal as lock sidecars", () => {
    expect([...DATABASE_OWNER_LOCK_SIDECARS]).toEqual([".owner", ".owner-journal"]);
  });

  it("a database folder holding only the database and its lock files is still OpenRig's own: 0700, and the lock files 0600", () => {
    const base = mkdtempSync(join(tmpdir(), "s4jl-privacy-"));
    roots.push(base);
    const dir = join(base, "db");
    mkdirSync(dir);
    const db = join(dir, "openrig.sqlite");
    for (const name of [db, `${db}.owner`, `${db}.owner-journal`]) writeFileSync(name, "", { mode: 0o644 });
    chmodSync(dir, 0o775);
    const result = securePrivateDb(db, nodeInstancePrivacy({ userHome: join(base, "user-home") }));
    expect(result).toMatchObject({ status: "secured", folder: "secured" });
    const mode = (path: string) => (statSync(path).mode & 0o777).toString(8);
    expect({ dir: mode(dir), lock: mode(`${db}.owner`), journal: mode(`${db}.owner-journal`) }).toEqual({ dir: "700", lock: "600", journal: "600" });
  });
});

describe("@openrig/daemon/database-ownership surface", () => {
  it("carries exactly the adapter's claim factory, and loads no SQLite binding of its own", () => {
    expect(Object.keys(surface).sort()).toEqual(["DAEMON_NOT_STARTED_DATABASE", "createDatabaseOwnershipClaim", "databaseOwnershipRoot"]);
    expect(surface.createDatabaseOwnershipClaim).toBe(createDatabaseOwnershipClaim);
    const valueImports = [...readFileSync(new URL("../src/adapters/sqlite-database-ownership.ts", import.meta.url), "utf8").matchAll(/^import (?!type )[^;]*from "([^"]+)"/gm)].map((m) => m[1]);
    expect(valueImports).toEqual(["node:fs", "node:os", "node:path", "../domain/database-ownership.js"]);
  });
});
