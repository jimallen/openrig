// workspaces-94097: MessageStore.accept() must acquire SQLite's write lock at transaction start (BEGIN IMMEDIATE)
// so a concurrent WAL writer cannot commit between getById's SELECT and OutboxHandler.record's INSERT and trigger
// an immediate SQLITE_BUSY_SNAPSHOT ("database is locked") that bypasses busy_timeout.
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb, isSqliteBusyError } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { logicalId } from "../src/domain/logical-id.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";

describe("workspaces-94097: MessageStore.accept WAL write-lock discipline", () => {
  const dirs: string[] = [];
  const dbs: Database.Database[] = [];

  afterEach(() => {
    for (const db of dbs) db.close();
    dbs.length = 0;
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
    dirs.length = 0;
  });

  function openSeededWalDb(): { dbPath: string; c1: Database.Database; c2: Database.Database; nodeId: ReturnType<RigRepository["addNode"]>["id"] } {
    const dir = mkdtempSync(join(tmpdir(), "outbox-accept-busy-"));
    dirs.push(dir);
    const dbPath = join(dir, "d.sqlite");
    const c1 = createDb(dbPath);
    dbs.push(c1);
    migrate(c1, ALL_MIGRATIONS);
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(c1));
    const rig = rigs.createRig("r1");
    const node = rigs.addNode(rig.id, logicalId("cx1"), { role: "worker", runtime: "codex" });
    const c2 = createDb(dbPath);
    dbs.push(c2);
    return { dbPath, c1, c2, nodeId: node.id };
  }

  it("holds the SQLite write lock before getById SELECT so a concurrent writer cannot cause SQLITE_BUSY_SNAPSHOT in OutboxHandler.record", () => {
    const { c1, c2, nodeId } = openSeededWalDb();
    c1.pragma("busy_timeout = 5000");
    // busy_timeout = 0 on the interloper so it fails immediately if c1 already holds BEGIN IMMEDIATE,
    // rather than stalling for 5s; under BEGIN DEFERRED c2 would commit and poison c1's snapshot.
    c2.pragma("busy_timeout = 0");

    let interloperAttempted = false;
    let interloperBlockedByWriteLock = false;
    const origPrepare = c1.prepare.bind(c1);
    const proxied = new Proxy(c1, {
      get(target, prop) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = origPrepare(sql);
            if (target.inTransaction && !interloperAttempted && sql.includes("SELECT") && sql.includes("outbox_entries")) {
              const origGet = stmt.get.bind(stmt);
              stmt.get = (...args: unknown[]) => {
                const res = origGet(...args);
                if (!interloperAttempted) {
                  interloperAttempted = true;
                  try {
                    new MessageStore(c2).accept(
                      { messageClass: "content", id: messageId("concurrent-other"), seat: "cx1@r1", sender: "lead@r1", body: "other" },
                      targetNode.node(nodeId),
                    );
                  } catch (err) {
                    if (isSqliteBusyError(err)) interloperBlockedByWriteLock = true;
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

    const accepted = new MessageStore(proxied).accept(
      { messageClass: "content", id: messageId("long"), seat: "cx1@r1", sender: "lead@r1", body: "hello" },
      targetNode.node(nodeId),
    );
    expect(accepted.id).toBe("long");
    expect(interloperAttempted).toBe(true);
    expect(interloperBlockedByWriteLock).toBe(true);
    expect(c1.prepare("SELECT outbox_id FROM outbox_entries WHERE outbox_id = ?").get("long")).toEqual({ outbox_id: "long" });
  });

  it("waits out a transient concurrent write lock via busy_timeout instead of failing immediately", async () => {
    const { dbPath, c1, nodeId } = openSeededWalDb();
    // Hold BEGIN IMMEDIATE in a child process for 80 ms so c1 must block in SQLite's busy handler and then succeed.
    const holderScript = [
      'import Database from "better-sqlite3";',
      "const db = new Database(process.argv[1]);",
      'db.exec("BEGIN IMMEDIATE");',
      'process.stdout.write("LOCKED\\n");',
      'setTimeout(() => { db.exec("COMMIT"); db.close(); }, 80);',
    ].join(" ");
    const child = spawn(process.execPath, ["--input-type=module", "-e", holderScript, dbPath], {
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
      child.on("exit", (code) => { if (!out.includes("LOCKED")) reject(new Error(`holder exited early: ${String(code)}`)); });
    });

    // Control: busy_timeout = 0 reproduces the locked failure deterministically while the holder owns the lock.
    c1.pragma("busy_timeout = 0");
    expect(() => new MessageStore(c1).accept(
      { messageClass: "content", id: messageId("zero-timeout"), seat: "cx1@r1", sender: "lead@r1", body: "fail" },
      targetNode.node(nodeId),
    )).toThrow(/database is locked/);

    // Fix: with busy_timeout set, BEGIN IMMEDIATE waits for the holder to commit and succeeds cleanly.
    c1.pragma("busy_timeout = 5000");
    const accepted = new MessageStore(c1).accept(
      { messageClass: "content", id: messageId("waited"), seat: "cx1@r1", sender: "lead@r1", body: "ok" },
      targetNode.node(nodeId),
    );
    expect(accepted.id).toBe("waited");
    await new Promise<void>((resolve) => child.once("exit", () => { resolve(); }));
  });
});
