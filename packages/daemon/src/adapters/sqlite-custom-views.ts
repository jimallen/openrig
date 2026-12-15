import { timeTextOf, type Instant } from "../domain/time-values.js";
import type Database from "better-sqlite3";
import { CustomViewDefinitionError, type CustomView, type CustomViewDefinitionVerdict, type CustomViewSaveMode, type CustomViewWrite, type CustomViews } from "../domain/custom-views.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import type { QueueTransitions } from "../domain/queue-transition-log.js";
import { ViewProjector, type ViewChangeEventSink, type ViewProjectorOptions, type ViewProjectorQueueItems } from "../domain/view-projector.js";
import { appendEventInTransaction } from "./sqlite-rig-event-log.js";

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

/** SQLite marks some administrative PRAGMAs read-only even when they can write statistics. */
function isQueryDefinition(definition: string): boolean {
  let offset = 0;
  while (offset < definition.length) {
    const character = definition[offset];
    if (character !== undefined && character.trim() === "") { offset++; continue; }
    if (definition.startsWith("--", offset)) {
      const end = definition.indexOf("\n", offset + 2);
      offset = end < 0 ? definition.length : end + 1;
      continue;
    }
    if (definition.startsWith("/*", offset)) {
      const end = definition.indexOf("*/", offset + 2);
      if (end < 0) return false;
      offset = end + 2;
      continue;
    }
    break;
  }
  const sql = definition.slice(offset).toUpperCase();
  return ["SELECT", "WITH"].some((keyword) => sql.startsWith(keyword) && !/[A-Z0-9_]/.test(sql[keyword.length] ?? ""));
}

export class SqliteCustomViews implements CustomViews {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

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
  validateDefinition(definition: string): CustomViewDefinitionVerdict {
    try {
      // prepare rejects chained statements. ATTACH is readonly in SQLite but
      // is not a row-producing query, so both SQLite properties are needed.
      const statement = this.db.prepare(definition);
      return statement.readonly && statement.reader && isQueryDefinition(definition) ? "read-only" : "not-read-only";
    } catch {
      return "invalid";
    }
  }
  acceptsLimit(definition: string): boolean { return !definition.toLowerCase().includes("limit"); }
  runDefinition(definition: string, limit: number): Record<string, unknown>[] {
    const verdict = this.validateDefinition(definition);
    if (verdict !== "read-only") throw new CustomViewDefinitionError(verdict);
    const sql = !this.acceptsLimit(definition) ? definition : `${definition.trim().replace(/;$/, "")} LIMIT ${String(limit)}`;
    const statement = this.db.prepare(sql);
    if (!statement.readonly || !statement.reader) throw new CustomViewDefinitionError("not-read-only");
    // SQLite's statement.readonly flag does not cover side effects of table-valued
    // pragma functions. query_only is enforced by SQLite on the executing connection.
    // This synchronous scope ends before markEvaluated writes on that same connection.
    const priorQueryOnly = this.db.pragma("query_only", { simple: true });
    this.db.pragma("query_only = ON");
    try {
      try {
        return statement.all() as Record<string, unknown>[];
      } catch (err) {
        if (err instanceof Error && "code" in err && err.code === "SQLITE_READONLY") {
          throw new CustomViewDefinitionError("not-read-only");
        }
        throw err;
      }
    } finally {
      this.db.pragma(priorQueryOnly === 1 ? "query_only = ON" : "query_only = OFF");
    }
  }
  markEvaluated(id: string, at: Instant): void {
    this.db.prepare("UPDATE views_custom SET last_evaluated_at = ? WHERE view_id = ?").run(at, id);
  }
}

export class SqliteViewChangeEventSink implements ViewChangeEventSink {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  persistViewChanged(viewName: string, cause: string): void {
    appendEventInTransaction(this.db, {
      type: "view.changed",
      viewName,
      cause,
    });
  }
}

/** Composes ViewProjector over one SQLite connection so the domain projector holds no EventBus or connection check. */
export function composeViewProjector(
  db: Database.Database,
  transitions: QueueTransitions,
  items: ViewProjectorQueueItems,
  opts?: ViewProjectorOptions,
): ViewProjector {
  if (!sqliteConnectionOf(items).sharesConnectionWith(db)) throw new Error("ViewProjector: Queue items must use the same database connection as db");
  return new ViewProjector(
    new SqliteCustomViews(db),
    transitions,
    items,
    new SqliteViewChangeEventSink(db),
    opts,
  );
}
