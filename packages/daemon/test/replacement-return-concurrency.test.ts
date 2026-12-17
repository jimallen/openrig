import { expect, it } from "vitest";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { replacementReturnsSchema } from "../src/db/migrations/152_replacement_returns.js";
import { must } from "./helpers/must.js";

it("serializes concurrent settlements from two database connections into one return", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "replacement-race-"));
  const dbPath = path.join(root, "race.db");
  const db = new Database(dbPath);
  let workers: Worker[] = [];
  try {
    db.exec(`PRAGMA journal_mode = WAL;
      CREATE TABLE outbox_entries(outbox_id TEXT PRIMARY KEY, sender_session TEXT, destination_session TEXT, body TEXT,
        target_node_id TEXT, target_node_recorded INTEGER NOT NULL DEFAULT 1, occupant_generation TEXT, retired_at TEXT, message_state TEXT, delivery_state TEXT, ack_detail TEXT);
      CREATE TABLE created_returns(id TEXT PRIMARY KEY, body TEXT NOT NULL);`);
    db.exec(replacementReturnsSchema.sql);
    db.exec("INSERT INTO outbox_entries(outbox_id, sender_session, destination_session, body, target_node_id, message_state, delivery_state) VALUES ('one', 'lead@rig', 'seat@rig', 'first', 'old', 'accepted', 'pending'), ('two', 'lead@rig', 'seat@rig', 'second', 'old', 'accepted', 'pending')");
    const source = fileURLToPath(new URL("../src/adapters/sqlite-replacement-returns.ts", import.meta.url));
    const bundled = await build({ entryPoints: [source], bundle: true, platform: "node", format: "cjs", packages: "external", write: false });
    const barrier = new SharedArrayBuffer(4);
    const code = `
      ${must(bundled.outputFiles[0]).text}
      const { parentPort, workerData } = require('node:worker_threads');
      const Database = require('better-sqlite3');
      (async () => {
        const { SqliteReplacementReturns } = module.exports;
        const db = new Database(workerData.dbPath, { timeout: 10000 });
        const barrier = new Int32Array(workerData.barrier);
        if (Atomics.add(barrier, 0, 1) + 1 === 2) Atomics.notify(barrier, 0, 2);
        else Atomics.wait(barrier, 0, 1, 10000);
        const id = workerData.id;
        new SqliteReplacementReturns(db).settle({ id, sender: 'lead@rig', seat: 'seat@rig', generation: null,
          target: { kind: 'node', nodeId: 'old' }, verdict: 'absent' },
          () => db.prepare("UPDATE outbox_entries SET message_state='undeliverable', delivery_state='failed' WHERE outbox_id=? AND message_state='accepted'").run(id).changes === 1,
          item => db.prepare('INSERT INTO created_returns(id, body) VALUES (?, ?)').run(item.qitemId, JSON.stringify(item)));
        db.close(); parentPort.postMessage('done');
      })().catch(error => { parentPort.postMessage({ error: String(error.stack || error) }); });`;
    workers = ["one", "two"].map((id) => new Worker(code, { eval: true, workerData: { dbPath, barrier, id } }));
    const results = await Promise.all(workers.map((worker) => new Promise<unknown>((resolve, reject) => {
      worker.once("message", resolve); worker.once("error", reject); worker.once("exit", (code) => { if (code !== 0) reject(new Error(`worker exited ${String(code)}`)); });
    })));
    expect(results).toEqual(["done", "done"]);
    const items = db.prepare("SELECT body FROM created_returns").all() as { body: string }[];
    expect(items).toHaveLength(1);
    const body = JSON.parse(must(items[0]).body) as { absent: { id: string }[] };
    expect(body.absent.map((row) => row.id).sort()).toEqual(["one", "two"]);
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
