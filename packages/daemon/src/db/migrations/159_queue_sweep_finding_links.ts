import type { Migration } from "../migrate.js";

/** workspaces-8rdb9: the stuck sweep asks which finding exists for one stuck row by its tag, not by reading every tagged row.
 *
 *  queue_sweep_finding_links holds one row per (decoded `stuck-sweep:<kind>:<qitem>` tag, holder row). Its key is the tag and then the
 *  order in which the sweep prefers a holder (open first, then newest updated, then newest created, then the last id), so the preferred
 *  holder is the first row of the tag, however many hold it (review 380). Four triggers keep it in step with queue_items, and the backfill
 *  below fills it for existing rows. A trigger never fails a queue write: tags that are not valid JSON (or NULL) are read as `[]`, hold no
 *  link, and are found through migration 150's idx_queue_items_unreadable_tags instead.
 *
 *  Additive only: a new table, one index and four triggers. The previous release runs on this schema unchanged and the triggers keep the
 *  table exact meanwhile. They use SQL's own functions only, so a connection that lacks stored_instant_ms can still write the queue. */

/** A stored time as text that sorts by its moment, in the three spellings storedInstantOf reads: ISO with or without milliseconds, and SQLite's
 *  own. strftime writes an impossible date (February 30) as another one, so the comparison refuses it. Anything else sorts after every time,
 *  because an unreadable time counts as the newest. */
const timeKeyOf = (time: string): string => {
  const canonical = `CASE WHEN ${time} GLOB '????-??-??T??:??:??.???Z' THEN ${time}
        WHEN ${time} GLOB '????-??-??T??:??:??Z' THEN substr(${time}, 1, 19) || '.000Z'
        WHEN ${time} GLOB '????-??-?? ??:??:??' THEN replace(${time}, ' ', 'T') || '.000Z' END`;
  return `CASE WHEN typeof(${time}) = 'text' AND strftime('%Y-%m-%dT%H:%M:%fZ', ${time}) = ${canonical} THEN ${canonical} ELSE 'unreadable' END`;
};
const closedOf = (row: string): string => `CASE WHEN ${row}.state IN ('pending', 'in-progress', 'blocked') THEN 0 ELSE 1 END`;

/** The links of one queue row. */
const linksOf = (row: string, from = ""): string => `INSERT OR IGNORE INTO queue_sweep_finding_links(tag, closed, updated, created, holder_qitem_id)
      SELECT j.value, ${closedOf(row)}, ${timeKeyOf(`${row}.ts_updated`)}, ${timeKeyOf(`${row}.ts_created`)}, ${row}.qitem_id
      FROM ${from}json_each(CASE WHEN json_valid(${row}.tags) THEN ${row}.tags ELSE '[]' END) j
      WHERE j.type = 'text' AND substr(j.value, 1, 12) = 'stuck-sweep:'`;

export const queueSweepFindingLinksSchema: Migration = {
  name: "159_queue_sweep_finding_links.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS queue_sweep_finding_links (
      tag TEXT NOT NULL,
      closed INTEGER NOT NULL,
      updated TEXT NOT NULL,
      created TEXT NOT NULL,
      holder_qitem_id TEXT NOT NULL,
      PRIMARY KEY (tag, closed, updated DESC, created DESC, holder_qitem_id DESC)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_queue_sweep_finding_links_holder ON queue_sweep_finding_links(holder_qitem_id);

    CREATE TRIGGER IF NOT EXISTS queue_sweep_finding_links_ai AFTER INSERT ON queue_items BEGIN
      ${linksOf("NEW")};
    END;
    CREATE TRIGGER IF NOT EXISTS queue_sweep_finding_links_au AFTER UPDATE OF tags, qitem_id ON queue_items BEGIN
      DELETE FROM queue_sweep_finding_links WHERE holder_qitem_id = OLD.qitem_id;
      ${linksOf("NEW")};
    END;
    CREATE TRIGGER IF NOT EXISTS queue_sweep_finding_links_ap AFTER UPDATE OF state, ts_updated, ts_created ON queue_items BEGIN
      UPDATE queue_sweep_finding_links SET closed = ${closedOf("NEW")}, updated = ${timeKeyOf("NEW.ts_updated")}, created = ${timeKeyOf("NEW.ts_created")}
      WHERE holder_qitem_id = NEW.qitem_id;
    END;
    CREATE TRIGGER IF NOT EXISTS queue_sweep_finding_links_ad AFTER DELETE ON queue_items BEGIN
      DELETE FROM queue_sweep_finding_links WHERE holder_qitem_id = OLD.qitem_id;
    END;

    ${linksOf("q", "queue_items q, ")};
  `,
};
