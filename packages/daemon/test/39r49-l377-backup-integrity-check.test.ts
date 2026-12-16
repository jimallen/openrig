// 39r49 L377: a pre-migration backup that opens, has a valid header, a schema and recorded migrations but whose pages are
// internally inconsistent (PRAGMA integrity_check != ok) must be refused, so a damaged backup is never published as the
// restore point the operator relies on before a migration runs.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { verifyPreMigrationBackupFile } from "../src/adapters/sqlite-migration-backup.js";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

/** A database that passes every other backup check (header, tables, schema_migrations row) with one damaged index key. */
function writeBackupWithDamagedIndex(dir: string, name: string): string {
  const file = path.join(dir, name);
  const db = new Database(file);
  db.exec("CREATE TABLE schema_migrations (name TEXT); INSERT INTO schema_migrations VALUES ('001_init.sql');");
  db.exec("CREATE TABLE seats (label TEXT); CREATE INDEX seats_label ON seats (label);");
  for (let i = 0; i < 5; i += 1) db.prepare("INSERT INTO seats VALUES (?)").run(`seat-label-${String(i)}`);
  const indexRoot = db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'seats_label'").pluck().get() as number;
  const pageSize = db.pragma("page_size", { simple: true }) as number;
  db.close();

  const bytes = fs.readFileSync(file);
  const pageStart = (indexRoot - 1) * pageSize;
  const keyAt = bytes.indexOf("seat-label-2", pageStart);
  if (keyAt < pageStart || keyAt >= pageStart + pageSize) throw new Error("fixture: index key not found on the index page");
  bytes[keyAt] = 0x58; // the index now disagrees with the table: "row N missing from index"
  fs.writeFileSync(file, bytes);
  return file;
}

describe("39r49 L377: pre-migration backup integrity_check is enforced", () => {
  it("refuses a backup whose integrity_check fails even though header, schema and migration rows are fine", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "39r49-l377-"));
    tempDirs.push(dir);
    const damaged = writeBackupWithDamagedIndex(dir, "damaged.sqlite");

    expect(() => verifyPreMigrationBackupFile(damaged)).toThrow(/failed integrity_check/);
  });

  it("control: the same shape without the damaged key verifies and reports its size", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "39r49-l377-"));
    tempDirs.push(dir);
    const file = path.join(dir, "healthy.sqlite");
    const db = new Database(file);
    db.exec("CREATE TABLE schema_migrations (name TEXT); INSERT INTO schema_migrations VALUES ('001_init.sql');");
    db.exec("CREATE TABLE seats (label TEXT); CREATE INDEX seats_label ON seats (label);");
    for (let i = 0; i < 5; i += 1) db.prepare("INSERT INTO seats VALUES (?)").run(`seat-label-${String(i)}`);
    db.close();

    expect(verifyPreMigrationBackupFile(file)).toEqual({ bytes: fs.statSync(file).size });
  });
});
