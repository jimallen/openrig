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

/** One past the last moment a Date holds: the rank of a time that cannot be read, which counts as the newest. */
const UNREADABLE = 8640000000000001;
/** A stored time as the milliseconds storedInstantMs reads in it, for each spelling it accepts: ISO with or without milliseconds, SQLite's own, and
 *  the six-digit signed years of ISO before 0000 and after 9999.
 *
 *  SQL's date functions read only the years 0000 to 9999. The calendar repeats every 400 years (146,097 days), so the time is read in the year of
 *  2000 to 2399 that has the same calendar, and the whole periods between are added. strftime writes an impossible date (February 30) as another
 *  one, so the comparison refuses it; it keeps the hour 24 and stops at a NUL, so those two are refused by name.
 *
 *  Migration 160 ranks with this too, with its own rank for a time that cannot be read. The text it gives here is already in databases: do not change it. */
export const momentOf = (time: string, unreadable: number = UNREADABLE): string => {
  const digits = (count: number): string => "[0-9]".repeat(count);
  return `(SELECT CASE WHEN strftime('%Y-%m-%dT%H:%M:%fZ', near) = near AND substr(near, 12, 2) < '24' AND abs(moment) < ${String(UNREADABLE)} THEN moment ELSE ${String(unreadable)} END
        FROM (SELECT near, strftime('%s', near) * 1000 + substr(near, 21, 3) + (year - substr(near, 1, 4)) / 400 * 12622780800000 AS moment
          FROM (SELECT year, (2000 + (year % 400 + 400) % 400) || rest AS near
            FROM (SELECT CAST(substr(iso, 1, length(iso) - 20) AS INTEGER) AS year, substr(iso, -20) AS rest
              FROM (SELECT CASE WHEN typeof(${time}) <> 'text' OR length(CAST(${time} AS BLOB)) <> length(${time}) THEN NULL
                WHEN ${time} GLOB '${digits(4)}-??-??T??:??:??.???Z' THEN ${time}
                WHEN ${time} GLOB '${digits(4)}-??-??T??:??:??Z' THEN replace(${time}, 'Z', '.000Z')
                WHEN ${time} GLOB '${digits(4)}-??-?? ??:??:??' THEN replace(${time}, ' ', 'T') || '.000Z'
                WHEN ${time} GLOB '+${digits(6)}-??-??T??:??:??.???Z' AND ${time} > '+01' THEN ${time}
                WHEN ${time} GLOB '-${digits(6)}-??-??T??:??:??.???Z' AND ${time} > '-000001' THEN ${time} END AS iso)))))`;
};
export const closedOf = (row: string): string => `CASE WHEN ${row}.state IN ('pending', 'in-progress', 'blocked') THEN 0 ELSE 1 END`;

/** The links of one queue row. */
const linksOf = (row: string, from = ""): string => `INSERT OR IGNORE INTO queue_sweep_finding_links(tag, closed, updated, created, holder_qitem_id)
      SELECT j.value, ${closedOf(row)}, ${momentOf(`${row}.ts_updated`)}, ${momentOf(`${row}.ts_created`)}, ${row}.qitem_id
      FROM ${from}json_each(CASE WHEN json_valid(${row}.tags) THEN ${row}.tags ELSE '[]' END) j
      WHERE j.type = 'text' AND substr(j.value, 1, 12) = 'stuck-sweep:'`;

export const queueSweepFindingLinksSchema: Migration = {
  name: "159_queue_sweep_finding_links.sql",
  sql: `
    CREATE TABLE IF NOT EXISTS queue_sweep_finding_links (
      tag TEXT NOT NULL,
      closed INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      created INTEGER NOT NULL,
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
      UPDATE queue_sweep_finding_links SET closed = ${closedOf("NEW")}, updated = ${momentOf("NEW.ts_updated")}, created = ${momentOf("NEW.ts_created")}
      WHERE holder_qitem_id = NEW.qitem_id;
    END;
    CREATE TRIGGER IF NOT EXISTS queue_sweep_finding_links_ad AFTER DELETE ON queue_items BEGIN
      DELETE FROM queue_sweep_finding_links WHERE holder_qitem_id = OLD.qitem_id;
    END;

    ${linksOf("q", "queue_items q, ")};
  `,
};
