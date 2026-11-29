// workspaces-s4jl: the database-ownership lock. A daemon holds `<db>.owner` exclusively for its life; anything that would move or remove
// the database claims the same lock first. These rows drive the real adapter, with a second process where the question is another process.
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { createDatabaseOwnershipClaim } from "../src/adapters/sqlite-database-ownership.js";
import { claimDaemonDatabase, claimDatabaseOwnership } from "../src/daemon-database-claim.js";
import { DATABASE_OWNER_LOCK_SIDECARS, databaseOwnerLockPath, type DatabaseOwnership } from "../src/domain/database-ownership.js";
import { securePrivateDb } from "../src/domain/instance-privacy.js";
import { nodeInstancePrivacy } from "../src/adapters/instance-privacy-fs.js";
import * as surface from "../src/database-ownership-surface.js";

const adapterUrl = pathToFileURL(fileURLToPath(new URL("../src/adapters/sqlite-database-ownership.ts", import.meta.url))).href;
const daemonRoot = fileURLToPath(new URL("..", import.meta.url));

const roots: string[] = [];
const children: ChildProcess[] = [];
const held: Array<Extract<DatabaseOwnership, { kind: "owned" }>> = [];

afterEach(async () => {
  for (const ownership of held.splice(0)) ownership.release();
  for (const child of children.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
  }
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
function claimInChild(dbPath: string, waitMs: number, marker?: string, forceCollect = false): { child: ChildProcess; kind: Promise<string> } {
  const script = `const { createDatabaseOwnershipClaim } = await import(${JSON.stringify(adapterUrl)});
const { default: Database } = await import("better-sqlite3");
const claimDatabaseOwnership = createDatabaseOwnershipClaim(() => Database);
${marker ? `(await import("node:fs")).writeFileSync(${JSON.stringify(marker)}, "");` : ""}
const outcome = claimDatabaseOwnership(${JSON.stringify(dbPath)}, { waitMs: ${waitMs} });
process.stdout.write(outcome.kind + "\\n");
${forceCollect ? `process.stdin.on("data", async () => { for (let i = 0; i < 20; i += 1) { await new Promise(r => setImmediate(r)); global.gc(); } process.stdout.write("collected\\n"); });` : ""}
// The outcome owns the SQLite connection. Keep it reachable until this child releases it; otherwise GC can silently drop the lock.
process.stdin.on("end", () => { if (outcome.kind === "owned") outcome.release(); process.stdout.write("released\\n"); });
process.stdin.resume();
setInterval(() => {}, 1 << 30);`;
  const child = spawn(process.execPath, [...(forceCollect ? ["--expose-gc"] : []), "--import", "tsx", "--input-type=module", "-e", script], { cwd: daemonRoot, stdio: ["pipe", "pipe", "pipe"] });
  children.push(child);
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const kind = new Promise<string>((resolve, reject) => {
    child.stdout.once("data", (chunk) => resolve(String(chunk).trim()));
    child.once("exit", (code) => reject(new Error(`claiming child exited (${code}) before answering: ${stderr}`)));
  });
  return { child, kind };
}

async function kill(child: ChildProcess): Promise<void> {
  const exited = once(child, "exit");
  child.kill("SIGKILL");
  await exited;
}

describe("workspaces-s4jl: the database-ownership lock", () => {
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
    const claims: string[] = [];
    const counting = (path: string, opts: { waitMs: number }) => { claims.push(path); return claimDatabaseOwnership(path, opts); };
    claimDaemonDatabase(dbPath, counting, 0);
    claimDaemonDatabase(dbPath, counting, 0);
    claimDaemonDatabase(":memory:", counting, 0);
    expect(claims).toEqual([dbPath]);
    const { kind } = claimInChild(dbPath, 0);
    expect(await kind).toBe("owned_elsewhere");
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
    expect(Object.keys(surface).sort()).toEqual(["DAEMON_NOT_STARTED_DATABASE", "createDatabaseOwnershipClaim"]);
    expect(surface.createDatabaseOwnershipClaim).toBe(createDatabaseOwnershipClaim);
    const valueImports = [...readFileSync(new URL("../src/adapters/sqlite-database-ownership.ts", import.meta.url), "utf8").matchAll(/^import (?!type )[^;]*from "([^"]+)"/gm)].map((m) => m[1]);
    expect(valueImports).toEqual(["node:fs", "../domain/database-ownership.js"]);
  });
});
