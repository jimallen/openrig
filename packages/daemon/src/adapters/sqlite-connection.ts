// The same-connection check, as adapter work (workspaces-pocg.9 U12d, the b5j3 plan's seam; first caller workspaces-apx4).
// better-sqlite3 runs one connection synchronously, and a write or read through a second connection falls outside the first one's
// transaction or snapshot. Which connection an adapter holds is a fact of SQLite, not of the model, so the comparison lives here, between
// concrete adapters: an owning adapter that composes another adapter checks it in its constructor. No domain file imports this module.
import type Database from "better-sqlite3";

/** A SQLite adapter that names the connection it reads or writes through. Adapter-only: no domain port carries it. */
export interface SqliteConnectionHolder {
  readonly connection: Database.Database;
}

/** Refuses a collaborator on another connection than `own`, with the guard's text (kept verbatim when a guard moves here from the domain). */
export function requireSameConnection(own: Database.Database, collaborator: SqliteConnectionHolder, message: string): void {
  if (collaborator.connection !== own) throw new Error(message);
}
