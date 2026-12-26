import type { Migration } from "../migrate.js";
import { closedOf, momentOf } from "./159_queue_sweep_finding_links.js";

/** workspaces-akzsu: a recovery lookup reads one row, however many rows hold the same `recovery-for:<qitem>` tag.
 *
 *  Migration 150's queue_recovery_links found the holders by key, and then every one of them was read and sorted. Here the key goes on in the
 *  order findQueueRecovery prefers a holder (open first, then newest updated, a time that cannot be read last, then the last id), so the
 *  preferred holder is the first row of the tag. A last tie is broken in SQLite's order of the ids, which is by code point: JavaScript's order
 *  differs only between a character from U+E000 to U+FFFF and one above U+FFFF (exec-cos accepted that, 2026-12-26).
 *
 *  The table is made again under its own name, with the columns it had and two more: a release that knows only migration 150 reads the same links
 *  from it, and the triggers keep it exact meanwhile. As before, a trigger never fails a queue write, rows whose tags are not valid JSON hold no
 *  link and are found through idx_queue_items_unreadable_tags, and only SQL's own functions are used. */

/** One before the first moment a Date holds: the rank of a time that cannot be read, which counts as the oldest. */
const UNREADABLE = -8640000000000001;

/** The links of one queue row. */
const linksOf = (row: string, from = ""): string => `INSERT OR IGNORE INTO queue_recovery_links(tag, closed, updated, holder_qitem_id)
      SELECT j.value, ${closedOf(row)}, ${momentOf(`${row}.ts_updated`, UNREADABLE)}, ${row}.qitem_id
      FROM ${from}json_each(CASE WHEN json_valid(${row}.tags) THEN ${row}.tags ELSE '[]' END) j
      WHERE j.type = 'text' AND substr(j.value, 1, 13) = 'recovery-for:'`;

export const queueRecoveryLinkOrderSchema: Migration = {
  name: "160_queue_recovery_link_order.sql",
  sql: `
    DROP TRIGGER IF EXISTS queue_recovery_links_ai;
    DROP TRIGGER IF EXISTS queue_recovery_links_au;
    DROP TRIGGER IF EXISTS queue_recovery_links_ad;
    DROP TABLE IF EXISTS queue_recovery_links;

    CREATE TABLE queue_recovery_links (
      tag TEXT NOT NULL,
      closed INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      holder_qitem_id TEXT NOT NULL,
      PRIMARY KEY (tag, closed, updated DESC, holder_qitem_id DESC)
    ) WITHOUT ROWID;
    CREATE INDEX idx_queue_recovery_links_holder ON queue_recovery_links(holder_qitem_id);

    CREATE TRIGGER queue_recovery_links_ai AFTER INSERT ON queue_items BEGIN
      ${linksOf("NEW")};
    END;
    CREATE TRIGGER queue_recovery_links_au AFTER UPDATE OF tags, qitem_id ON queue_items BEGIN
      DELETE FROM queue_recovery_links WHERE holder_qitem_id = OLD.qitem_id;
      ${linksOf("NEW")};
    END;
    CREATE TRIGGER queue_recovery_links_ap AFTER UPDATE OF state, ts_updated ON queue_items BEGIN
      UPDATE queue_recovery_links SET closed = ${closedOf("NEW")}, updated = ${momentOf("NEW.ts_updated", UNREADABLE)} WHERE holder_qitem_id = NEW.qitem_id;
    END;
    CREATE TRIGGER queue_recovery_links_ad AFTER DELETE ON queue_items BEGIN
      DELETE FROM queue_recovery_links WHERE holder_qitem_id = OLD.qitem_id;
    END;

    ${linksOf("q", "queue_items q, ")};
  `,
};
