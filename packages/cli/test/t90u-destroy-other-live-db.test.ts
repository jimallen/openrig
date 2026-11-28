import { describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildDestroyPlan, claimDatabaseWithoutWaiting, executeDestroy, findOpenFileHoldersWithLsof, type DestroyDeps } from "../src/destroy-helpers.js";

describe("destroy preserves another live database in its state root", () => {
  it.each([true, false])("leaves another process's database in place when backup=%s", async (backup) => {
    const root = mkdtempSync(join(tmpdir(), "t90u-destroy-"));
    const stateRoot = join(root, "state");
    const otherDb = join(stateRoot, "other.sqlite");
    mkdirSync(stateRoot);
    const child = spawn(process.execPath, ["-e", "const Database = require('better-sqlite3'); const db = new Database(process.argv[1]); db.exec('CREATE TABLE data (id INTEGER)'); process.stdout.write('ready\\n'); process.stdin.resume();", otherDb], { stdio: ["pipe", "pipe", "pipe"] });
    const exited = once(child, "exit");
    try {
      const ready = await Promise.race([once(child.stdout, "data"), exited.then(() => { throw new Error("database holder exited before ready"); })]);
      expect(String(ready[0])).toContain("ready");
      const deps: DestroyDeps = {
        stopDaemon: vi.fn(async () => {}), inspectListener: vi.fn(async () => ({ kind: "unreachable" as const })),
        findListeningPid: () => null, killProcess: () => {}, exists: existsSync,
        renamePath: renameSync, removePath: (path) => rmSync(path, { recursive: true, force: true }),
        mkdirp: (path) => { mkdirSync(path, { recursive: true }); },
        listManagedTmuxSessions: () => [], listManagedHcSeats: () => [],
        killHcSeat: async () => "killed" as const, sleep: async () => {}, now: () => new Date("2026-01-01T00:00:00Z"),
        claimDatabase: claimDatabaseWithoutWaiting, findOpenFileHolders: findOpenFileHoldersWithLsof,
      };
      const plan = buildDestroyPlan("state", backup, {
        stateRoot, dbPath: join(stateRoot, "configured.sqlite"), transcriptsPath: join(stateRoot, "transcripts"),
        daemonHost: "", daemonPort: 0, noDaemon: "private test home",
      }, deps);
      await executeDestroy(plan, deps);
      expect(existsSync(otherDb), "the live database must not move with the state root").toBe(true);
    } finally {
      child.stdin.end();
      await exited;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
