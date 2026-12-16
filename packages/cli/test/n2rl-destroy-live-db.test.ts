import { describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import Database from "better-sqlite3";
import { buildDestroyPlan, createClaimDatabaseWithoutWaiting, executeDestroy, findOpenFileHoldersWithLsof, type DestroyDeps } from "../src/destroy-helpers.js";

describe("workspaces-n2rl: external live database during destroy", () => {
  it.each([[true, true], [true, false], [false, true], [false, false]])("preserves a database held by another process (inside=%s, backup=%s)", async (inside, backup) => {
    const root = mkdtempSync(join(tmpdir(), "s4jl-child-"));
    const stateRoot = join(root, "state");
    const dbPath = join(inside ? stateRoot : root, "openrig.sqlite");
    mkdirSync(stateRoot);
    const child = spawn(process.execPath, ["-e", "const Database = require('better-sqlite3'); const db = new Database(process.argv[1]); db.exec('CREATE TABLE data (id INTEGER)'); process.stdout.write('ready\\n'); process.stdin.resume();", dbPath], { stdio: ["pipe", "pipe", "pipe"] });
    const exit = once(child, "exit");
    try {
      const ready: unknown[] = await Promise.race([once(child.stdout, "data"), exit.then(() => { throw new Error("database holder exited before becoming ready"); })]);
      expect(String(ready[0])).toContain("ready");
      const deps: DestroyDeps = {
        stopDaemon: vi.fn(() => Promise.resolve()), inspectListener: vi.fn(() => Promise.resolve({ kind: "unreachable" as const })),
        findListeningPid: () => null, killProcess: () => { /* noop */ }, exists: existsSync,
        renamePath: renameSync, removePath: (p) => { rmSync(p, { recursive: true, force: true }); },
        mkdirp: (p) => { mkdirSync(p, { recursive: true }); }, listManagedTmuxSessions: () => [],
        listManagedHcSeats: () => [], killHcSeat: () => Promise.resolve("killed" as const), sleep: () => Promise.resolve(), now: () => new Date("2026-01-01T00:00:00Z"),
        claimDatabase: createClaimDatabaseWithoutWaiting(() => join(root, "owner-locks")), findOpenFileHolders: findOpenFileHoldersWithLsof,
      };
      const plan = buildDestroyPlan("state", backup, { stateRoot, dbPath, transcriptsPath: join(stateRoot, "transcripts"), daemonHost: "", daemonPort: 0, noDaemon: "private home" }, deps);
      await executeDestroy(plan, deps);
      expect(existsSync(dbPath)).toBe(true);
    } finally {
      child.stdin.end();
      await exit;
      rmSync(root, { recursive: true, force: true });
    }
  });
  it.each([true, false])("does not remove or move an external database held by another connection (backup=%s)", async (backup) => {
    const root = mkdtempSync(join(tmpdir(), "n2rl-destroy-"));
    const stateRoot = join(root, "other-home");
    const dbPath = join(root, "live", "openrig.sqlite");
    mkdirSync(stateRoot);
    mkdirSync(join(root, "live"));
    const db = new Database(dbPath);
    try {
      db.exec("CREATE TABLE queue_transition_wakes (transition_id INTEGER)");
      expect(db.prepare("SELECT count(*) AS n FROM queue_transition_wakes").get()).toEqual({ n: 0 });
      const deps: DestroyDeps = {
        stopDaemon: vi.fn(() => Promise.resolve()), inspectListener: vi.fn(() => Promise.resolve({ kind: "unreachable" as const })),
        findListeningPid: () => null, killProcess: () => { /* noop */ }, exists: existsSync,
        renamePath: renameSync, removePath: (p) => { rmSync(p, { recursive: true, force: true }); },
        mkdirp: (p) => { mkdirSync(p, { recursive: true }); }, listManagedTmuxSessions: () => [],
        listManagedHcSeats: () => [], killHcSeat: () => Promise.resolve("killed" as const), sleep: () => Promise.resolve(), now: () => new Date("2026-01-01T00:00:00Z"),
        claimDatabase: createClaimDatabaseWithoutWaiting(() => join(root, "owner-locks")), findOpenFileHolders: findOpenFileHoldersWithLsof,
      };
      const plan = buildDestroyPlan("state", backup, { stateRoot, dbPath, transcriptsPath: join(stateRoot, "transcripts"), daemonHost: "", daemonPort: 0, noDaemon: "no daemon for this home" }, deps);
      expect(plan.targets.some((target) => target.kind === "db_file" && target.path === dbPath)).toBe(true);
      await executeDestroy(plan, deps);
      expect(db.prepare("SELECT count(*) AS n FROM queue_transition_wakes").get()).toEqual({ n: 0 });
      expect(existsSync(dbPath)).toBe(true);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
