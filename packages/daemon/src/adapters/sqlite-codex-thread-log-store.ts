import fs from "node:fs";
import Database from "better-sqlite3";
import type { CodexDbFiles, CodexThreadLogStore } from "../domain/codex-thread-id.js";

export const nodeCodexDbFiles: CodexDbFiles = {
  listDir: (dirPath) => fs.readdirSync(dirPath),
  exists: (filePath) => fs.existsSync(filePath),
};

export const sqliteCodexThreadLogStore: CodexThreadLogStore = {
  files: nodeCodexDbFiles,
  findLoggedThreadIds(dbPath, pid, minTs) {
    try {
      const db = new Database(dbPath, { readonly: true });
      try {
        // Strict start-second gate preserves the existing PID reuse boundary.
        const rows = db.prepare(
          "SELECT DISTINCT thread_id FROM logs WHERE process_uuid LIKE ? AND thread_id IS NOT NULL AND ts > ?",
        ).all(`pid:${String(pid)}:%`, minTs) as { thread_id: string }[];
        return rows.map((row) => row.thread_id);
      } finally {
        db.close();
      }
    } catch {
      /* Missing logs provide no process identity. */
      return [];
    }
  },
  findRetainedConversationIds(dbPath, candidateIds, sources) {
    if (candidateIds.length === 0 || sources.length === 0) return [];
    try {
      const db = new Database(dbPath, { readonly: true });
      try {
        const select = db.prepare(
          `SELECT id FROM threads WHERE id = ? AND source IN (${sources.map(() => "?").join(", ")}) AND rollout_path IS NOT NULL AND rollout_path != ''`,
        );
        const found: string[] = [];
        for (const id of candidateIds) {
          if (select.get(id, ...sources)) found.push(id);
        }
        return found;
      } finally {
        db.close();
      }
    } catch {
      /* Missing native state is not evidence of a conversation. */
      return [];
    }
  },
};
