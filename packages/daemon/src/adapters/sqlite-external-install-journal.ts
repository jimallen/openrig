import type Database from "better-sqlite3";
import type { ExternalInstallJournal } from "../domain/external-install-executor.js";
import { bindSqliteConnection } from "./sqlite-connection-identity.js";
import { safeSqliteInteger } from "./sqlite-safe-integer.js";

export function sqliteExternalInstallJournal(db: Database.Database): ExternalInstallJournal {
  const journal: ExternalInstallJournal = {
    record(entry) {
      const safeSeq = safeSqliteInteger(entry.seq, "bootstrap_actions.seq");
      db.prepare(
        `INSERT INTO bootstrap_actions (id, bootstrap_id, seq, action_kind, subject_type, subject_name, provider, command_preview, status, detail_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        entry.id,
        entry.bootstrapId,
        safeSeq,
        "external_install",
        entry.actionKind,
        entry.requirementName,
        entry.provider,
        entry.commandPreview,
        entry.status,
        JSON.stringify(entry.detail),
      );
    },
  };
  bindSqliteConnection(journal, db);
  return journal;
}
