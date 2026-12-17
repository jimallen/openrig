import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { createCooperativeLockPruner, createLockPruner } from "../src/adapters/sqlite-database-ownership.js";
import { sweepOwnershipLocksCooperatively } from "../src/daemon-database-claim.js";
import { killIfRunning, spawnDaemonEntrypoint } from "./helpers/daemon-entrypoint.js";
import { waitUntil } from "./helpers/hc-private-core.js";
import { must } from "./helpers/must.js";

it("starts the cooperative sweep after the daemon binds", () => {
  const entry = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  expect(entry).toMatch(/setImmediate\(\(\) => \{\s*void sweepOwnershipLocksCooperatively\(/);
});

it("lets another event-loop turn run before a private lock sweep finishes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "l553-private-"));
  const root = join(dir, "locks"); mkdirSync(root);
  try {
    for (let i = 1; i <= 40; i++) writeFileSync(join(root, `1-${String(i)}.owner`), "");
    let checked = 0;
    const hook = { beforeOpen: () => { checked += 1; } };
    const prune = createCooperativeLockPruner(() => Database, () => root, hook);
    const otherTurn: Promise<number> = new Promise((resolve) => setImmediate(() => { resolve(checked); }));
    const result = prune({ held: [], graceMs: 0 });
    const beforeFinished = await otherTurn;
    const report = await result;
    expect(beforeFinished).toBeGreaterThan(0);
    expect(beforeFinished).toBeLessThanOrEqual(16);
    expect(report.removed).toHaveLength(40);
    expect(report.held).toEqual([]);
    expect(report.skipped).toEqual([]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("does not hold a candidate lock when another event-loop turn runs", async () => {
  const dir = mkdtempSync(join(tmpdir(), "l553-turn-lock-"));
  const root = join(dir, "locks"); mkdirSync(root);
  const probe = (file: string): string => {
    let db: Database.Database | undefined;
    try {
      db = new Database(file, { fileMustExist: true, timeout: 0 });
      db.pragma("locking_mode = EXCLUSIVE");
      db.exec("BEGIN EXCLUSIVE");
      return "unlocked";
    } catch (error) {
      if (!existsSync(file)) return "removed";
      return (error as { code?: string }).code ?? String(error);
    } finally { db?.close(); }
  };
  try {
    const controlFile = join(dir, "held.sqlite");
    const control = new Database(controlFile);
    try {
      control.pragma("locking_mode = EXCLUSIVE");
      control.exec("BEGIN EXCLUSIVE");
      expect(probe(controlFile)).toBe("SQLITE_BUSY");
    } finally { control.close(); }
    for (let i = 1; i <= 40; i++) writeFileSync(join(root, `1-${String(i)}.owner`), "");
    const observed: string[] = [];
    const prune = createCooperativeLockPruner(() => Database, () => root, {
      beforeOpen: (file) => { setImmediate(() => { observed.push(probe(file)); }); },
    });
    const report = await prune({ held: [], graceMs: 0 });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(report.removed).toHaveLength(40);
    expect(observed).toHaveLength(40);
    expect(observed).not.toContain("SQLITE_BUSY");
    expect(observed.every((value) => value === "removed" || value === "unlocked")).toBe(true);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("keeps the synchronous sweep's classification and files on a private root", async () => {
  const dir = mkdtempSync(join(tmpdir(), "l553-parity-"));
  try {
    const roots = [join(dir, "sync"), join(dir, "cooperative")];
    for (const root of roots) {
      mkdirSync(root);
      for (const name of ["1-1.owner", "1-1.owner-journal", "1-2.owner", "stray", "1-3.owner-journal"]) {
        writeFileSync(join(root, name), "");
      }
    }
    const options = { held: [{ device: 1n, inode: 2n }], graceMs: 0 };
    const sync = createLockPruner(() => Database, () => must(roots[0]))(options);
    const cooperative = await createCooperativeLockPruner(() => Database, () => must(roots[1]))(options);
    expect(cooperative).toEqual(sync);
    expect(cooperative.removed).toEqual(["1-1.owner"]);
    expect(cooperative.skipped).toEqual([
      { name: "1-2.owner", reason: "held by this process" },
      { name: "1-3.owner-journal", reason: "a journal without its lock" },
      { name: "stray", reason: "not an identity lock name" },
    ]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("logs the completed cooperative sweep and reports a failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "l553-composition-"));
  try {
    const root = join(dir, "locks"); mkdirSync(root);
    writeFileSync(join(root, "1-1.owner"), "");
    const lines: string[] = [];
    const prune = createCooperativeLockPruner(() => Database, () => root);
    const report = await sweepOwnershipLocksCooperatively([], (options) => prune({ ...options, graceMs: 0 }), (line) => lines.push(line));
    expect(report?.removed).toEqual(["1-1.owner"]);
    expect(lines).toEqual(["[db-owner] lock sweep: removed 1, held by another process 0, left 0"]);
    const failure = await sweepOwnershipLocksCooperatively([], () => Promise.reject(new Error("unavailable")), (line) => lines.push(line));
    expect(failure).toBeNull();
    expect(lines.at(-1)).toBe("[db-owner] lock sweep failed: unavailable");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

it("a private daemon sweeps only its private account lock root", async () => {
  const dir = mkdtempSync(join(tmpdir(), "l553-daemon-"));
  const account = join(dir, "account");
  const home = join(dir, "instance");
  const root = join(account, ".local", "state", "openrig", "db-owner");
  const shim = join(dir, "private-user.mjs");
  mkdirSync(root, { recursive: true, mode: 0o700 });
  mkdirSync(home, { mode: 0o700 });
  for (let i = 1; i <= 40; i++) writeFileSync(join(root, `1-${String(i)}.owner`), "");
  // Only the child sees this override. Advance its clock so the private files are older than the production grace.
  writeFileSync(shim, `import os from 'node:os'; import { syncBuiltinESMExports } from 'node:module';
os.userInfo = () => ({ username: 'l553-private', uid: process.getuid?.() ?? -1, gid: process.getgid?.() ?? -1, shell: null, homedir: ${JSON.stringify(account)} });
syncBuiltinESMExports(); const now = Date.now; Date.now = () => now() + 70000;\n`);
  let daemon: Awaited<ReturnType<typeof spawnDaemonEntrypoint>> | undefined;
  try {
    const adapter = new URL("../dist/adapters/sqlite-database-ownership.js", import.meta.url).href;
    const proof = spawnSync(process.execPath, ["--import", shim, "--input-type=module", "-e", `import { databaseOwnershipRoot } from ${JSON.stringify(adapter)}; process.stdout.write(databaseOwnershipRoot());`], { encoding: "utf8" });
    expect(proof.status).toBe(0);
    expect(proof.stdout).toBe(root);
    daemon = await spawnDaemonEntrypoint({ home, nodeArgs: ["--import", shim], readyTimeoutMs: 80_000 });
    await waitUntil(() => Promise.resolve(must(daemon).stdout()), (text) => text.includes("[db-owner] lock sweep:"), "private lock sweep", 15_000);
    expect(daemon.stdout()).toMatch(/\[db-owner\] lock sweep: removed 40, held by another process 0/);
    expect(existsSync(join(root, "1-1.owner"))).toBe(false);
  } finally {
    if (daemon) {
      const exited = daemon.child.exitCode === null && daemon.child.signalCode === null ? once(daemon.child, "exit") : null;
      killIfRunning(daemon.child);
      if (exited) await exited;
    }
    rmSync(dir, { recursive: true, force: true });
  }
}, 320_000);
