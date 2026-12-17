// workspaces-qxov9: deterministic reproduction and regression suite for SQLITE_BUSY / SQLITE_BUSY_SNAPSHOT
// in SqliteSessionRecords read-then-write transactions (bind, mintTenure, recordResumeAttempt,
// restampResumeFreshness, writeResumeToken, applyResumeIdentityWrite).
//
// Under BEGIN DEFERRED, an initial SELECT acquires a WAL read snapshot without taking the write lock.
// If a concurrent process (such as message-pump-census-daemon.ts writing outbox_entries every 40ms) holds
// a write lock or commits before the subsequent UPDATE/INSERT, SQLite fails immediately with
// SQLITE_BUSY / SQLITE_BUSY_SNAPSHOT in ~0ms, completely bypassing busy_timeout.
// BEGIN IMMEDIATE acquires the write lock up front so busy_timeout waits out transient writers cleanly.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb, isSqliteBusyError } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { NodeId } from "../src/domain/node-id.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";

interface WalFixture {
  dbPath: string;
  c1: Database.Database;
  c2: Database.Database;
  nodeId: NodeId;
  sessionId: string;
  close(): void;
}

function openSeededWalDb(dir: string): WalFixture {
  const dbPath = path.join(dir, "d.sqlite");
  const c1 = createDb(dbPath);
  migrate(c1, ALL_MIGRATIONS);
  const rigs = new RigRepository(new SqliteRigRepositoryRecords(c1));
  const rig = rigs.createRig("cr1");
  const node = rigs.addNode(rig.id, mintLogicalId("cx1"), { role: "worker", runtime: "codex" });
  const records = new SqliteSessionRecords(c1);
  const session = new SessionRegistry(records).registerSession(node.id, mintSessionName("cx1@cr1"));
  records.bind(node.id, { attachmentType: "hc", tmuxSession: "cx1@cr1", terminalAddress: "hc://term-1" });
  const c2 = createDb(dbPath);
  return {
    dbPath,
    c1,
    c2,
    nodeId: node.id,
    sessionId: session.id,
    close: () => {
      c2.close();
      c1.close();
    },
  };
}

/**
 * Intercept the first SELECT executed inside an active transaction on `c1` and trigger an interloping
 * write on `c2` (with busy_timeout=0).
 * - Under BEGIN DEFERRED: `c2` commits freely, advancing WAL and poisoning `c1`'s snapshot so `c1`'s
 *   subsequent UPDATE/INSERT fails immediately with SQLITE_BUSY_SNAPSHOT.
 * - Under BEGIN IMMEDIATE: `c1` already owns the write lock before the SELECT, so `c2` fails with
 *   SQLITE_BUSY and `c1` commits cleanly.
 */
function withInterloperAfterSelect(
  c1: Database.Database,
  c2: Database.Database,
  selectMatcher: string,
  interloperWrite: (db: Database.Database) => void,
): { proxied: Database.Database; state: { attempted: boolean; blockedByWriteLock: boolean } } {
  c1.pragma("busy_timeout = 5000");
  c2.pragma("busy_timeout = 0");
  const state = { attempted: false, blockedByWriteLock: false };
  const origPrepare = c1.prepare.bind(c1);
  const proxied = new Proxy(c1, {
    get(target, prop) {
      if (prop === "prepare") {
        return (sql: string) => {
          const stmt = origPrepare(sql);
          if (target.inTransaction && !state.attempted && sql.includes("SELECT") && sql.includes(selectMatcher)) {
            const origGet = stmt.get.bind(stmt);
            stmt.get = (...args: unknown[]) => {
              const res = origGet(...args);
              if (!state.attempted) {
                state.attempted = true;
                try {
                  interloperWrite(c2);
                } catch (err) {
                  if (isSqliteBusyError(err)) state.blockedByWriteLock = true;
                  else throw err;
                }
              }
              return res;
            };
          }
          return stmt;
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value === "function") {
        return (...args: unknown[]): unknown => Reflect.apply(value, target, args);
      }
      return value;
    },
  });
  return { proxied, state };
}

function bumpOtherTable(db: Database.Database): void {
  db.prepare("UPDATE rigs SET name = name || '!'").run();
}

describe("workspaces-qxov9: SqliteSessionRecords read-then-write transactions use BEGIN IMMEDIATE", () => {
  it("bind (seedSeatBinding): waits out a real second-process BEGIN IMMEDIATE write lock via busy_timeout instead of failing in 0ms", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qxov9-2proc-"));
    try {
      const fx = openSeededWalDb(dir);
      try {
        // Measure configured busy_timeout explicitly (lesson agents-etpq: never assume it).
        expect(fx.c1.pragma("busy_timeout", { simple: true })).toBe(5000);
        expect(fx.c1.pragma("journal_mode", { simple: true })).toBe("wal");

        // Hold BEGIN IMMEDIATE in a second OS process (simulating message-pump-census-daemon.ts writing d.sqlite)
        // for 120ms — well under the 5000ms busy_timeout.
        const holderScript = [
          'import Database from "better-sqlite3";',
          "const db = new Database(process.argv[1]);",
          'db.pragma("journal_mode = WAL");',
          'db.exec("BEGIN IMMEDIATE");',
          'db.prepare("UPDATE rigs SET name = name || \'!\'").run();',
          'process.stdout.write("LOCKED\\n");',
          'setTimeout(() => { db.exec("COMMIT"); db.close(); }, 120);',
        ].join(" ");
        const child = spawn(process.execPath, ["--input-type=module", "-e", holderScript, fx.dbPath], {
          cwd: process.cwd(),
          stdio: ["ignore", "pipe", "pipe"],
        });
        await new Promise<void>((resolve, reject) => {
          let out = "";
          child.stdout.on("data", (chunk: Buffer) => {
            out += chunk.toString("utf8");
            if (out.includes("LOCKED")) resolve();
          });
          child.on("error", reject);
          child.on("exit", (code) => {
            if (!out.includes("LOCKED")) reject(new Error(`holder exited before locking: code=${String(code)}`));
          });
        });

        // Exact call chain from message-pump-census.real.test.ts:168 (seatFixture.launch -> seedSeatBinding -> SqliteSessionRecords.bind).
        // Under BEGIN DEFERRED this fails in ~2ms at sqlite-session-records.ts:511 bypassing busy_timeout=5000.
        // Under BEGIN IMMEDIATE it waits ~120ms for the child to commit and succeeds cleanly.
        const bound = seedSeatBinding(new SessionRegistry(new SqliteSessionRecords(fx.c1)), fx.nodeId, {
          attachmentType: "hc",
          tmuxSession: "cx1@cr1",
          terminalAddress: "hc://term-2",
        });
        expect(bound.terminalAddress).toBe("hc://term-2");

        await new Promise<void>((resolve) => {
          if (child.exitCode !== null) resolve();
          else child.once("exit", () => { resolve(); });
        });
      } finally {
        fx.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("bind: holds write lock before SELECT so a concurrent WAL commit cannot trigger SQLITE_BUSY_SNAPSHOT", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qxov9-bind-"));
    try {
      const fx = openSeededWalDb(dir);
      try {
        const { proxied, state } = withInterloperAfterSelect(fx.c1, fx.c2, "FROM bindings", bumpOtherTable);
        const bound = new SqliteSessionRecords(proxied).bind(fx.nodeId, {
          attachmentType: "hc",
          tmuxSession: "cx1@cr1",
          terminalAddress: "hc://term-next",
        });
        expect(bound.terminalAddress).toBe("hc://term-next");
        expect(state).toEqual({ attempted: true, blockedByWriteLock: true });
      } finally {
        fx.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("mintTenure: holds write lock before SELECT so a concurrent WAL commit cannot trigger SQLITE_BUSY_SNAPSHOT", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qxov9-tenure-"));
    try {
      const fx = openSeededWalDb(dir);
      try {
        const { proxied, state } = withInterloperAfterSelect(fx.c1, fx.c2, "FROM occupant_tenures", bumpOtherTable);
        const tenure = new SqliteSessionRecords(proxied).mintTenure(fx.nodeId, "fresh");
        expect(tenure.generationOrdinal).toBeGreaterThanOrEqual(1);
        expect(state).toEqual({ attempted: true, blockedByWriteLock: true });
      } finally {
        fx.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recordResumeAttempt: holds write lock before SELECT so a concurrent WAL commit cannot trigger SQLITE_BUSY_SNAPSHOT", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qxov9-attempt-"));
    try {
      const fx = openSeededWalDb(dir);
      try {
        const { proxied, state } = withInterloperAfterSelect(fx.c1, fx.c2, "FROM sessions", bumpOtherTable);
        const updated = new SqliteSessionRecords(proxied).recordResumeAttempt(fx.sessionId, "codex_id", "01941234-5678-7abc-8def-0123456789ab");
        expect(updated).toBe(true);
        expect(state).toEqual({ attempted: true, blockedByWriteLock: true });
      } finally {
        fx.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restampResumeFreshness: holds write lock before SELECT so a concurrent WAL commit cannot trigger SQLITE_BUSY_SNAPSHOT", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qxov9-restamp-"));
    try {
      const fx = openSeededWalDb(dir);
      try {
        const token = "01941234-5678-7abc-8def-0123456789cd";
        expect(new SqliteSessionRecords(fx.c1).writeResumeToken(fx.sessionId, "codex_id", token, "hook")).toEqual({ written: true });
        const { proxied, state } = withInterloperAfterSelect(fx.c1, fx.c2, "FROM sessions", bumpOtherTable);
        const updated = new SqliteSessionRecords(proxied).restampResumeFreshness(fx.sessionId, "codex_id", token);
        expect(updated).toBe(true);
        expect(state).toEqual({ attempted: true, blockedByWriteLock: true });
      } finally {
        fx.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writeResumeToken: holds write lock before SELECT so a concurrent WAL commit cannot trigger SQLITE_BUSY_SNAPSHOT", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qxov9-write-token-"));
    try {
      const fx = openSeededWalDb(dir);
      try {
        const { proxied, state } = withInterloperAfterSelect(fx.c1, fx.c2, "FROM sessions", bumpOtherTable);
        const result = new SqliteSessionRecords(proxied).writeResumeToken(fx.sessionId, "codex_id", "01941234-5678-7abc-8def-0123456789ef", "hook");
        expect(result).toEqual({ written: true });
        expect(state).toEqual({ attempted: true, blockedByWriteLock: true });
      } finally {
        fx.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("applyResumeIdentityWrite: holds write lock before inner writeResumeToken SELECT so a concurrent WAL commit cannot trigger SQLITE_BUSY_SNAPSHOT", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qxov9-apply-id-"));
    try {
      const fx = openSeededWalDb(dir);
      try {
        const { proxied, state } = withInterloperAfterSelect(fx.c1, fx.c2, "FROM sessions", bumpOtherTable);
        const written = new SqliteSessionRecords(proxied).applyResumeIdentityWrite(
          fx.sessionId,
          "codex_id",
          "01941234-5678-7abc-8def-0123456789aa",
          { consumeLaunch: true, rotation: null },
        );
        expect(written).toBe(true);
        expect(state).toEqual({ attempted: true, blockedByWriteLock: true });
      } finally {
        fx.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("control: read-only resumeIdentityFacts stays DEFERRED and does not block a concurrent writer", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qxov9-readonly-"));
    try {
      const fx = openSeededWalDb(dir);
      try {
        const { proxied, state } = withInterloperAfterSelect(fx.c1, fx.c2, "FROM sessions", bumpOtherTable);
        const facts = new SqliteSessionRecords(proxied).resumeIdentityFacts({
          seat: fx.nodeId,
          session: fx.sessionId,
          type: "codex_id",
          token: null,
          generation: null,
        });
        expect(facts.tenure.readable).toBe(true);
        expect(state).toEqual({ attempted: true, blockedByWriteLock: false });
      } finally {
        fx.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("control: bind() still nests cleanly as a savepoint inside an outer transaction", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qxov9-nested-"));
    try {
      const fx = openSeededWalDb(dir);
      try {
        const records = new SqliteSessionRecords(fx.c1);
        expect(() => {
          fx.c1.transaction(() => {
            records.bind(fx.nodeId, { attachmentType: "hc", tmuxSession: "cx1@cr1", terminalAddress: "hc://term-rolled-back" });
            throw new Error("rollback outer");
          }).immediate();
        }).toThrow("rollback outer");
        expect(records.bindingOf(fx.nodeId)?.terminalAddress).toBe("hc://term-1");
      } finally {
        fx.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
