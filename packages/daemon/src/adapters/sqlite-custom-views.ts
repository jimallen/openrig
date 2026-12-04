import { timeTextOf, type Instant } from "../domain/time-values.js";
import type Database from "better-sqlite3";
import type { CustomView, CustomViewSaveMode, CustomViewWrite, CustomViews } from "../domain/custom-views.js";
import type { QueueItems } from "../domain/queue-items.js";

interface CustomViewRow {
  view_id: string;
  view_name: string;
  definition: string;
  registered_by_session: string;
  registered_at: string;
  last_evaluated_at: string | null;
}

function fromRow(row: CustomViewRow): CustomView {
  return { viewId: row.view_id, viewName: row.view_name, definition: row.definition,
    registeredBySession: row.registered_by_session, registeredAt: timeTextOf(row.registered_at),
    lastEvaluatedAt: row.last_evaluated_at === null ? null : timeTextOf(row.last_evaluated_at) };
}

export class SqliteCustomViews implements CustomViews {
  constructor(private readonly db: Database.Database) {}

  sharesQueueSnapshot(items: Pick<QueueItems, "sharesConnectionWith">): boolean { return items.sharesConnectionWith(this.db); }
  getByName(name: string): CustomView | null {
    const row = this.db.prepare("SELECT * FROM views_custom WHERE view_name = ?").get(name) as CustomViewRow | undefined;
    return row ? fromRow(row) : null;
  }
  getById(id: string): CustomView | null {
    const row = this.db.prepare("SELECT * FROM views_custom WHERE view_id = ?").get(id) as CustomViewRow | undefined;
    return row ? fromRow(row) : null;
  }
  list(): CustomView[] {
    return (this.db.prepare("SELECT * FROM views_custom ORDER BY view_name ASC").all() as CustomViewRow[]).map(fromRow);
  }
  save(view: CustomViewWrite, mode: CustomViewSaveMode): void {
    if (mode === "update") {
      this.db.prepare("UPDATE views_custom SET definition = ?, registered_by_session = ?, registered_at = ? WHERE view_id = ?")
        .run(view.definition, view.registeredBySession, view.registeredAt, view.viewId);
    } else {
      this.db.prepare("INSERT INTO views_custom (view_id, view_name, definition, registered_by_session, registered_at) VALUES (?, ?, ?, ?, ?)")
        .run(view.viewId, view.viewName, view.definition, view.registeredBySession, view.registeredAt);
    }
  }
  delete(id: string): void { this.db.prepare("DELETE FROM views_custom WHERE view_id = ?").run(id); }
  acceptsLimit(definition: string): boolean { return !definition.toLowerCase().includes("limit"); }
  runDefinition(definition: string, limit: number): Record<string, unknown>[] {
    const sql = !this.acceptsLimit(definition) ? definition : `${definition.trim().replace(/;$/, "")} LIMIT ${limit}`;
    return this.db.prepare(sql).all() as Record<string, unknown>[];
  }
  markEvaluated(id: string, at: Instant): void {
    this.db.prepare("UPDATE views_custom SET last_evaluated_at = ? WHERE view_id = ?").run(at, id);
  }
}
