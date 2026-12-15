import { expect, it } from "vitest";
import { createDb } from "../src/db/connection.js";
import { SqliteInstallRepository } from "../src/adapters/sqlite-install-repository.js";

it.each([1.5, "bad", Buffer.from([1]), 9007199254740991n])("refuses an unsafe stored or next journal sequence", (bad) => {
  const db = createDb();
  try {
    db.exec(`CREATE TABLE install_journal (id TEXT PRIMARY KEY, install_id TEXT NOT NULL, seq INTEGER NOT NULL, action TEXT NOT NULL,
      export_type TEXT NOT NULL, classification TEXT NOT NULL, target_path TEXT NOT NULL, backup_path TEXT, before_hash TEXT,
      after_hash TEXT, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT NOT NULL DEFAULT 'then', UNIQUE(install_id, seq))`);
    db.prepare("INSERT INTO install_journal(id,install_id,seq,action,export_type,classification,target_path) VALUES ('old','install',?,'copy','test','test','target')").run(bad);
    const repo = new SqliteInstallRepository(db);
    expect(() => repo.createJournalEntry({ installId: "install", action: "copy", exportType: "test", classification: "test", targetPath: "next" }))
      .toThrow("stored_numeric_unavailable");
    expect(db.prepare("SELECT count(*) AS n FROM install_journal").get()).toEqual({ n: 1 });
  } finally { db.close(); }
});
