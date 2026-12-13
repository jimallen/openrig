import type Database from "better-sqlite3";

const hasColumnCache: WeakMap<Database.Database, boolean> = new WeakMap();

/** Fixtures that list their migrations by hand may stop before 121 (production always has it). Without the column an hc row cannot register a pane. */
export function hasTerminalAddress(db: Database.Database): boolean {
  let known = hasColumnCache.get(db);
  if (known === undefined) {
    known = db.prepare("PRAGMA table_info(bindings)").all()
      .some((row) => (row as { name?: string }).name === "terminal_address");
    // Only a positive answer is kept: a database that gains the column later (a migration run on the same handle) is asked again.
    if (known) hasColumnCache.set(db, known);
  }
  return known;
}

/**
 * The SQL expression for the registered pane of the `bindings` row aliased `alias` (default `b`): the terminal address for an
 * `hc` row, `tmux_pane` otherwise. The alias is interpolated, so it must be a literal identifier of the caller's own.
 */
export function registeredPaneSql(db: Database.Database, alias = "b"): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(alias)) throw new Error(`invalid SQL alias ${JSON.stringify(alias)}`);
  return hasTerminalAddress(db)
    ? `(CASE WHEN ${alias}.attachment_type = 'hc' THEN ${alias}.terminal_address ELSE ${alias}.tmux_pane END)`
    : `${alias}.tmux_pane`;
}
