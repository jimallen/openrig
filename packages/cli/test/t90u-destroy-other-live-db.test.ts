import { describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { buildDestroyPlan, createClaimDatabaseWithoutWaiting, executeDestroy, findOpenFileHoldersWithLsof, type DestroyDeps } from "../src/destroy-helpers.js";

describe("destroy preserves another live database in its state root", () => {
  it.each([[true, "database"], [false, "database"], [true, "file"], [false, "file"]] as const)("leaves another process's open item in place (backup=%s, kind=%s)", async (backup, kind) => {
    const root = mkdtempSync(join(tmpdir(), "t90u-destroy-"));
    const stateRoot = join(root, "state");
    const nested = join(stateRoot, "nested");
    const otherDb = join(nested, kind === "database" ? "other.sqlite" : "ordinary.txt");
    mkdirSync(nested, { recursive: true });
    if (kind === "file") writeFileSync(otherDb, "content");
    const script = kind === "database"
      ? "const Database = require('better-sqlite3'); const db = new Database(process.argv[1]); db.exec('CREATE TABLE data (id INTEGER)'); process.stdout.write('ready\\n'); process.stdin.resume();"
      : "const fs = require('node:fs'); const fd = fs.openSync(process.argv[1], 'r'); process.stdout.write('ready\\n'); process.stdin.resume();";
    const child = spawn(process.execPath, ["-e", script, otherDb], { stdio: ["pipe", "pipe", "pipe"] });
    const exited = once(child, "exit");
    try {
      const ready = await Promise.race([once(child.stdout, "data"), exited.then(() => { throw new Error("database holder exited before ready"); })]);
      expect(String(ready[0])).toContain("ready");
      const deps: DestroyDeps = {
        stopDaemon: vi.fn(async () => { /* noop */ }), inspectListener: vi.fn(() => Promise.resolve({ kind: "unreachable" as const })),
        findListeningPid: () => null, killProcess: () => { /* noop */ }, exists: existsSync,
        renamePath: renameSync, removePath: (path) => {
          if (path !== stateRoot) throw new Error("refusing to remove a path outside this private fixture");
          rmSync(path, { recursive: true, force: true });
        },
        mkdirp: (path) => { mkdirSync(path, { recursive: true }); },
        listManagedTmuxSessions: () => [], listManagedHcSeats: () => [],
        killHcSeat: () => Promise.resolve("killed" as const), sleep: async () => { /* noop */ }, now: () => new Date("2026-01-01T00:00:00Z"),
        claimDatabase: createClaimDatabaseWithoutWaiting(() => join(root, "owner-locks")), findOpenFileHolders: findOpenFileHoldersWithLsof,
      };
      const plan = buildDestroyPlan("state", backup, {
        stateRoot, dbPath: join(stateRoot, "configured.sqlite"), transcriptsPath: join(stateRoot, "transcripts"),
        daemonHost: "", daemonPort: 0, noDaemon: "private test home",
      }, deps);
      const result = await executeDestroy(plan, deps);
      expect(result.databaseRefused).toContain("state root");
      expect(result.databaseRefused).toContain(String(child.pid));
      expect(existsSync(otherDb), "the open item must not move with the state root").toBe(true);
    } finally {
      child.stdin.end();
      await exited;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds a nested ordinary file and no holder after it closes", async () => {
    const root = mkdtempSync(join(tmpdir(), "t90u-lsof-"));
    const nested = join(root, "nested");
    mkdirSync(nested);
    const file = join(nested, "ordinary.txt");
    writeFileSync(file, "content");
    const child = spawn(process.execPath, ["-e", "const fs = require('node:fs'); const fd = fs.openSync(process.argv[1], 'r'); process.stdout.write('ready\\n'); process.stdin.resume();", file], { stdio: ["pipe", "pipe", "pipe"] });
    const exited = once(child, "exit");
    try {
      const ready = await Promise.race([once(child.stdout, "data"), exited.then(() => { throw new Error("file holder exited before ready"); })]);
      expect(String(ready[0])).toContain("ready");
      expect(findOpenFileHoldersWithLsof([root], "tree")).toEqual({ kind: "found", pids: [child.pid] });
      child.stdin.end();
      await exited;
      expect(findOpenFileHoldersWithLsof([root], "tree")).toEqual({ kind: "found", pids: [] });
    } finally {
      child.stdin.end();
      await exited;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("releases the configured database lock when another open file refuses the move", async () => {
    const root = mkdtempSync(join(tmpdir(), "t90u-lock-release-"));
    const stateRoot = join(root, "state");
    mkdirSync(stateRoot);
    const dbPath = join(stateRoot, "configured.sqlite");
    new Database(dbPath).close();
    try {
      const findOpenFileHolders = vi.fn((_paths: string[], scope?: "files" | "tree") =>
        ({ kind: "found" as const, pids: scope === "tree" ? [417] : [] }));
      const deps: DestroyDeps = {
        stopDaemon: vi.fn(async () => { /* noop */ }), inspectListener: vi.fn(() => Promise.resolve({ kind: "unreachable" as const })),
        findListeningPid: () => null, killProcess: () => { /* noop */ }, exists: existsSync,
        renamePath: renameSync, removePath: (path) => {
          if (path !== stateRoot) throw new Error("refusing to remove a path outside this private fixture");
          rmSync(path, { recursive: true, force: true });
        },
        mkdirp: (path) => { mkdirSync(path, { recursive: true }); },
        listManagedTmuxSessions: () => [], listManagedHcSeats: () => [],
        killHcSeat: () => Promise.resolve("killed" as const), sleep: async () => { /* noop */ }, now: () => new Date("2026-01-01T00:00:00Z"),
        claimDatabase: createClaimDatabaseWithoutWaiting(() => join(root, "owner-locks")), findOpenFileHolders,
      };
      const plan = buildDestroyPlan("state", false, {
        stateRoot, dbPath, transcriptsPath: join(stateRoot, "transcripts"), daemonHost: "", daemonPort: 0, noDaemon: "private test home",
      }, deps);
      const result = await executeDestroy(plan, deps);
      expect(result.databaseRefused).toContain("417");
      expect(existsSync(dbPath)).toBe(true);
      expect(findOpenFileHolders).toHaveBeenCalledWith([stateRoot], "tree");
      const claim = createClaimDatabaseWithoutWaiting(() => join(root, "owner-locks"))(dbPath);
      expect(claim.kind).toBe("owned");
      if (claim.kind === "owned") claim.release();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports an incomplete scan and retains a holder found before an error", () => {
    const root = mkdtempSync(join(tmpdir(), "t90u-lsof-error-"));
    const program = join(root, "lsof");
    try {
      vi.stubEnv("PATH", root);
      const argsFile = join(root, "args");
      vi.stubEnv("T90U_ARGS_FILE", argsFile);
      writeFileSync(program, "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"$T90U_ARGS_FILE\"\nprintf 'incomplete scan\\n' >&2\nexit 1\n", { mode: 0o700 });
      expect(findOpenFileHoldersWithLsof([root], "tree")).toEqual({ kind: "unavailable", reason: "incomplete scan" });
      expect(readFileSync(argsFile, "utf8").trim().split("\n")).toEqual(["-t", "-x", "f", "+D", root]);
      writeFileSync(program, "#!/bin/sh\nprintf '417\\n'\nprintf 'incomplete scan\\n' >&2\nexit 2\n", { mode: 0o700 });
      expect(findOpenFileHoldersWithLsof([root], "tree")).toEqual({ kind: "found", pids: [417] });
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("warns when the state-root scan is unavailable", async () => {
    const root = mkdtempSync(join(tmpdir(), "t90u-unavailable-"));
    const stateRoot = join(root, "state");
    mkdirSync(stateRoot);
    try {
      const deps: DestroyDeps = {
        stopDaemon: vi.fn(async () => { /* noop */ }), inspectListener: vi.fn(() => Promise.resolve({ kind: "unreachable" as const })),
        findListeningPid: () => null, killProcess: () => { /* noop */ }, exists: existsSync,
        renamePath: renameSync, removePath: (path) => {
          if (path !== stateRoot) throw new Error("refusing to remove a path outside this private fixture");
          rmSync(path, { recursive: true, force: true });
        },
        mkdirp: (path) => { mkdirSync(path, { recursive: true }); },
        listManagedTmuxSessions: () => [], listManagedHcSeats: () => [],
        killHcSeat: () => Promise.resolve("killed" as const), sleep: async () => { /* noop */ }, now: () => new Date("2026-01-01T00:00:00Z"),
        claimDatabase: createClaimDatabaseWithoutWaiting(() => join(root, "owner-locks")), findOpenFileHolders: () => ({ kind: "unavailable", reason: "scan unavailable" }),
      };
      const plan = buildDestroyPlan("state", false, {
        stateRoot, dbPath: join(stateRoot, "configured.sqlite"), transcriptsPath: join(stateRoot, "transcripts"),
        daemonHost: "", daemonPort: 0, noDaemon: "private test home",
      }, deps);
      const result = await executeDestroy(plan, deps);
      expect(result.warnings).toContain(`Could not list the processes holding files in ${stateRoot} open (scan unavailable); other open files may not be protected.`);
      expect(result.stateRecreated).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
