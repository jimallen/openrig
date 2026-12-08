import type { Migration } from "../migrate.js";

/** workspaces-epw2: a recovery lookup reads the rows that carry `recovery-for:<qitem>`, not every recovery row ever written.
 *
 *  queue_recovery_links holds one row per (decoded recovery tag, holder row): exactly what
 *  `json_valid(tags) AND EXISTS (SELECT 1 FROM json_each(tags) WHERE value = ?)` matches for a tag that starts with
 *  `recovery-for:`. Three triggers keep it in step with queue_items on every insert, tag or id update and delete, and the
 *  backfill below fills it for existing rows. A trigger never fails a queue write: tags that are not valid JSON (or NULL)
 *  are read as `[]`, so such a row holds no link and stays with the damaged-tags lookup, which
 *  idx_queue_items_unreadable_tags bounds to rows whose tags are not valid JSON.
 *
 *  Additive only: a new table, two indexes and three triggers. The previous release runs on this schema unchanged (its
 *  migrate() ignores names it does not know and it never reads the table); the triggers keep the table exact meanwhile. */
const recoveryLinksOf = (tags: string, holder: string, from = ""): string => `SELECT j.value, ${holder} FROM ${from}json_each(CASE WHEN json_valid(${tags}) THEN ${tags} ELSE '[]' END) j
      WHERE j.type = 'text' AND substr(j.value, 1, 13) = 'recovery-for:'`;

export const queueRecoveryLinksSchema: Migration = {
  name: "150_queue_recovery_links.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS queue_recovery_links (
      tag TEXT NOT NULL,
      holder_qitem_id TEXT NOT NULL,
      PRIMARY KEY (tag, holder_qitem_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_queue_recovery_links_holder ON queue_recovery_links(holder_qitem_id);

    CREATE TRIGGER IF NOT EXISTS queue_recovery_links_ai AFTER INSERT ON queue_items BEGIN
      INSERT OR IGNORE INTO queue_recovery_links(tag, holder_qitem_id) ${recoveryLinksOf("NEW.tags", "NEW.qitem_id")};
    END;
    CREATE TRIGGER IF NOT EXISTS queue_recovery_links_au AFTER UPDATE OF tags, qitem_id ON queue_items BEGIN
      DELETE FROM queue_recovery_links WHERE holder_qitem_id = OLD.qitem_id;
      INSERT OR IGNORE INTO queue_recovery_links(tag, holder_qitem_id) ${recoveryLinksOf("NEW.tags", "NEW.qitem_id")};
    END;
    CREATE TRIGGER IF NOT EXISTS queue_recovery_links_ad AFTER DELETE ON queue_items BEGIN
      DELETE FROM queue_recovery_links WHERE holder_qitem_id = OLD.qitem_id;
    END;

    INSERT OR IGNORE INTO queue_recovery_links(tag, holder_qitem_id)
      ${recoveryLinksOf("q.tags", "q.qitem_id", "queue_items q, ")};

    CREATE INDEX IF NOT EXISTS idx_queue_items_unreadable_tags ON queue_items(qitem_id) WHERE NOT json_valid(tags);
  `,
};
