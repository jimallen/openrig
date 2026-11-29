// workspaces-6tqw: the stored_instant_ms SQL function is on every connection the daemon opens to its OWN database, the read-only ones
// included, so a query those connections run can order by a stored instant without "no such function: stored_instant_ms".
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { openRsiReadOnlyDatabase } from "../src/domain/rsi/telemetry-source.js";
import { openDaemonDbReadonly } from "../src/domain/crash/crash-cart-discovery.js";
import { storedInstantMs } from "../src/domain/time-values.js";

const dirs: string[] = [];
const open: Database.Database[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
  // Only the files this test made, then the empty dir: no recursive delete.
  for (const dir of dirs.splice(0)) {
    for (const name of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, name));
    fs.rmdirSync(dir);
  }
});

function daemonDbFile(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "openrig-6tqw-"));
  dirs.push(dir);
  const file = path.join(dir, "openrig.sqlite");
  const db = createDb(file);
  db.exec("CREATE TABLE t(ts TEXT)");
  db.prepare("INSERT INTO t(ts) VALUES (?), (?), (?)").run("2026-09-05 12:00:00", "2026-09-05T11:00:00Z", "not a time");
  db.close();
  return file;
}

const ORDERED = "SELECT ts FROM t ORDER BY stored_instant_ms(ts) ASC NULLS FIRST";

describe("stored_instant_ms on every daemon-database connection (workspaces-6tqw)", () => {
  const factories: Array<[string, (file: string) => Database.Database]> = [
    ["createDb", (file) => createDb(file)],
    ["openRsiReadOnlyDatabase (the RSI sources' read-only handle)", openRsiReadOnlyDatabase],
    ["openDaemonDbReadonly (crash-cart's read of a copied daemon DB)", openDaemonDbReadonly],
  ];
  for (const [name, openWith] of factories) {
    it(`${name} orders by stored instant, an unreadable time first, and computes what storedInstantMs computes`, () => {
      const db = openWith(daemonDbFile());
      open.push(db);
      expect((db.prepare(ORDERED).all() as Array<{ ts: string }>).map((r) => r.ts)).toEqual(["not a time", "2026-09-05T11:00:00Z", "2026-09-05 12:00:00"]);
      expect(db.prepare("SELECT stored_instant_ms(?) AS ms").get("2026-09-05T11:00:00Z")).toEqual({ ms: storedInstantMs("2026-09-05T11:00:00Z") });
    });
  }

  it("census: every `new Database(` in packages/daemon/src is one of the known sites, and those on the daemon's own database are the three above", () => {
    const src = path.resolve(__dirname, "../src");
    const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((name) => name.endsWith(".ts"));
    expect(files.length).toBeGreaterThan(500); // positive control: the walk saw the tree
    const sites: string[] = [];
    for (const name of files) {
      const text = fs.readFileSync(path.join(src, name), "utf8");
      const count = text.match(/new Database\(/g)?.length ?? 0;
      if (count > 0) sites.push(`${name.split(path.sep).join("/")}:${count}`);
    }
    expect(sites.sort()).toEqual([
      // The daemon's own database: each registers stored_instant_ms (rows above).
      "db/connection.ts:1",
      "domain/crash/crash-cart-discovery.ts:1",
      "domain/rsi/telemetry-source.ts:1",
      // The ownership adapter opens the sibling .owner lock database, not the daemon database, solely to hold an exclusive lock.
      "adapters/sqlite-database-ownership.ts:1",
      // Codex's own state and log databases: another schema, which no daemon query that orders by a stored instant reads.
      "domain/codex-thread-id.ts:2",
      "domain/context-usage-store.ts:1",
      "domain/seat-restart-in-place.ts:1",
    ].sort());
  });
});
