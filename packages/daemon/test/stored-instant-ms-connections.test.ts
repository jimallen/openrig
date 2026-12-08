// workspaces-6tqw: the stored_instant_ms SQL function is on every connection the daemon opens to its OWN database, the read-only ones
// included, so a query those connections run can order by a stored instant without "no such function: stored_instant_ms".
import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { createDb, registerStoredInstantMs } from "../src/db/connection.js";
import { openDaemonDbReadonly } from "../src/adapters/sqlite-crash-cart-facts.js";
import * as domainSqliteTime from "../src/domain/sqlite-time.js";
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
      "adapters/sqlite-crash-cart-facts.ts:1",
      // Read-only verification of a staged pre-migration backup copy of the daemon database (workspaces-vas2):
      // opens the backup file solely for PRAGMA integrity_check, sqlite_master, and COUNT(*) on schema_migrations,
      // closes the handle in finally without returning it, and never calls stored_instant_ms or orders by a stored instant.
      "adapters/sqlite-migration-backup.ts:1",
      // The ownership adapter opens .owner lock databases, never the daemon database, solely to hold an exclusive lock: the claim's own
      // lock, and (workspaces-lwpv) the pruner's open of a lock file it may remove.
      "adapters/sqlite-database-ownership.ts:2",
      // Codex's own state and log databases: another schema, which no daemon query that orders by a stored instant reads.
      "adapters/sqlite-codex-thread-log-store.ts:2",
      "adapters/node-context-usage-sources.ts:1",
      "adapters/node-in-place-restart-io.ts:1",
    ].sort());

    // Pin the safety rationale for adapters/sqlite-migration-backup.ts: readonly open, closed in finally, no stored_instant_ms or ORDER BY.
    const backupSource = fs.readFileSync(path.join(src, "adapters/sqlite-migration-backup.ts"), "utf8");
    expect(backupSource).toMatch(/new Database\(filePath,\s*\{\s*readonly:\s*true,\s*fileMustExist:\s*true\s*\}\)/);
    expect(backupSource).toMatch(/finally\s*\{\s*checkDb\.close\(\);\s*\}/);
    expect(backupSource).not.toMatch(/stored_instant_ms|ORDER BY/i);
    expect(backupSource).not.toMatch(/return\s+checkDb\b/);
  });

  it("registerStoredInstantMs lives in db/connection (not domain/sqlite-time) and binds stored_instant_ms on a raw connection", () => {
    const domainSource = fs.readFileSync(path.resolve(__dirname, "../src/domain/sqlite-time.ts"), "utf8");
    expect(Object.keys(domainSqliteTime)).not.toContain("registerStoredInstantMs");
    expect(domainSource).not.toContain("SqlFunctionHost");
    expect(domainSource).not.toMatch(/\.function\s*\(/);

    const db = new Database(":memory:");
    open.push(db);
    registerStoredInstantMs(db);
    expect(db.prepare("SELECT stored_instant_ms(?) AS ms").get("2026-09-05T11:00:00Z")).toEqual({ ms: storedInstantMs("2026-09-05T11:00:00Z") });
    expect(db.prepare("SELECT stored_instant_ms(?) AS ms").get("2026-09-05 12:00:00")).toEqual({ ms: storedInstantMs("2026-09-05 12:00:00") });
    expect(db.prepare("SELECT stored_instant_ms(?) AS ms").get("not a time")).toEqual({ ms: null });
    expect(db.prepare("SELECT stored_instant_ms(NULL) AS ms").get()).toEqual({ ms: null });
    expect(db.prepare("SELECT stored_instant_ms(12345) AS ms").get()).toEqual({ ms: null });
  });
});
