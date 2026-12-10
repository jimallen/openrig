import type Database from "better-sqlite3";
import type { NodeId } from "../domain/node-id.js";
import type { SessionName } from "../domain/session-name.js";
import { WatchdogAutoRegistration, type WatchdogAutoRegistrationDeps } from "../domain/watchdog-auto-registration.js";
import type { WatchdogCoverageCandidate, WatchdogRegistrationFacts } from "../domain/watchdog-registration-facts.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

/** Reads registration facts on the same connection as the job writer. */
export class SqliteWatchdogRegistrationFacts implements WatchdogRegistrationFacts {
  private readonly db: Database.Database;
  constructor(db: Database.Database) {
    this.db = db;
  }

  rigNameOfSeat(nodeId: NodeId): string | null {
    const row = this.db.prepare(
      `SELECT r.name AS rig_name FROM nodes n LEFT JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?`,
    ).get(nodeId) as { rig_name: string | null } | undefined;
    return row?.rig_name ?? null;
  }

  coverageCandidates(): WatchdogCoverageCandidate[] {
    const rows = this.db.prepare(
      `SELECT node_id, session_name, status FROM sessions ORDER BY created_at DESC, id DESC`,
    ).all() as Array<{ node_id: NodeId; session_name: SessionName; status: string }>;
    return rows.map(row => ({ nodeId: row.node_id, sessionName: row.session_name, status: row.status }));
  }

  aliasCandidates(nodeId: NodeId): SessionName[] {
    const rows = this.db.prepare(
      `SELECT session_name FROM sessions WHERE node_id = ? ORDER BY created_at ASC, id ASC`,
    ).all(nodeId) as Array<{ session_name: SessionName }>;
    return rows.map(row => row.session_name);
  }
}

/** Composes WatchdogAutoRegistration over one SQLite connection so the domain service holds no connection check. */
export function composeWatchdogAutoRegistration(
  db: Database.Database,
  deps: Omit<WatchdogAutoRegistrationDeps, "facts">,
): WatchdogAutoRegistration {
  if (!sqliteConnectionOf(deps.jobsRepo).sharesConnectionWith(db)) throw new Error("WatchdogAutoRegistration: watchdog jobs must use the same database connection as db");
  return new WatchdogAutoRegistration({
    ...deps,
    facts: new SqliteWatchdogRegistrationFacts(db),
  });
}
