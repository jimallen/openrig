import type { Migration } from "../migrate.js";

/** workspaces-8rdb9: the stuck sweep asks whether a finding exists for one stuck row by its tag, not by reading every tagged row.
 *
 *  The shape is migration 150's: queue_sweep_finding_links holds one row per (decoded `stuck-sweep:<kind>:<qitem>` tag, holder row), three
 *  triggers keep it in step with queue_items, and the backfill below fills it for existing rows. A trigger never fails a queue write: tags
 *  that are not valid JSON (or NULL) are read as `[]`, hold no link, and are found through idx_queue_items_unreadable_tags instead.
 *
 *  Additive only: a new table, one index and three triggers. The previous release runs on this schema unchanged and the triggers keep the
 *  table exact meanwhile. */
const findingLinksOf = (tags: string, holder: string, from = ""): string => `SELECT j.value, ${holder} FROM ${from}json_each(CASE WHEN json_valid(${tags}) THEN ${tags} ELSE '[]' END) j
      WHERE j.type = 'text' AND substr(j.value, 1, 12) = 'stuck-sweep:'`;

export const queueSweepFindingLinksSchema: Migration = {
  name: "159_queue_sweep_finding_links.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS queue_sweep_finding_links (
      tag TEXT NOT NULL,
      holder_qitem_id TEXT NOT NULL,
      PRIMARY KEY (tag, holder_qitem_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_queue_sweep_finding_links_holder ON queue_sweep_finding_links(holder_qitem_id);

    CREATE TRIGGER IF NOT EXISTS queue_sweep_finding_links_ai AFTER INSERT ON queue_items BEGIN
      INSERT OR IGNORE INTO queue_sweep_finding_links(tag, holder_qitem_id) ${findingLinksOf("NEW.tags", "NEW.qitem_id")};
    END;
    CREATE TRIGGER IF NOT EXISTS queue_sweep_finding_links_au AFTER UPDATE OF tags, qitem_id ON queue_items BEGIN
      DELETE FROM queue_sweep_finding_links WHERE holder_qitem_id = OLD.qitem_id;
      INSERT OR IGNORE INTO queue_sweep_finding_links(tag, holder_qitem_id) ${findingLinksOf("NEW.tags", "NEW.qitem_id")};
    END;
    CREATE TRIGGER IF NOT EXISTS queue_sweep_finding_links_ad AFTER DELETE ON queue_items BEGIN
      DELETE FROM queue_sweep_finding_links WHERE holder_qitem_id = OLD.qitem_id;
    END;

    INSERT OR IGNORE INTO queue_sweep_finding_links(tag, holder_qitem_id)
      ${findingLinksOf("q.tags", "q.qitem_id", "queue_items q, ")};
  `,
};
