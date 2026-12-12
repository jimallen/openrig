import type Database from "better-sqlite3";
import { storedTimeOf } from "../domain/time-values.js";
import { nodeId } from "../domain/node-id.js";
import { rigId } from "../domain/rig-id.js";
import { sessionName, type SessionName } from "../domain/session-name.js";
import type { DivergenceSeatFact, DivergenceSessionFact, ModelDivergencePopulationReader } from "../domain/model-divergence/population.js";

/** Reads seat facts and running session facts; the domain owns population decisions. */
export class SqliteModelDivergencePopulationReader implements ModelDivergencePopulationReader {
  private readonly db: Database.Database;
  private readonly generation: (name: SessionName) => string | null;

  constructor(db: Database.Database, generation: (name: SessionName) => string | null) {
    this.db = db;
    this.generation = generation;
  }

  readRunningSessions(): { seats: DivergenceSeatFact[]; sessions: DivergenceSessionFact[] } {
    return this.db.transaction(() => ({ seats: this.readSeats(), sessions: this.readSessions() }))();
  }

  private readSeats(): DivergenceSeatFact[] {
    const rows = this.db.prepare(`
      SELECT n.id AS nodeId, r.id AS rigId, r.name AS rigName, n.logical_id AS logicalId,
             n.runtime AS runtime, n.model AS pinnedModel
        FROM nodes n JOIN rigs r ON r.id = n.rig_id
    `).all() as Array<{ nodeId: string; rigId: string; rigName: string; logicalId: string; runtime: string | null; pinnedModel: string | null }>;
    return rows.map((row) => ({ ...row, nodeId: nodeId(row.nodeId), rigId: rigId(row.rigId) }));
  }

  private readSessions(): DivergenceSessionFact[] {
    const rows = this.db.prepare(`
      SELECT s.node_id AS nodeId, s.id AS id, s.session_name AS sessionName,
             s.status AS status, s.created_at AS createdAt
        FROM sessions s JOIN nodes n ON n.id = s.node_id JOIN rigs r ON r.id = n.rig_id
       WHERE s.status = 'running'
    `).all() as Array<{ nodeId: string; id: string; sessionName: string; status: string; createdAt: string }>;
    return rows.map((row) => ({ ...row, nodeId: nodeId(row.nodeId), sessionName: sessionName(row.sessionName), createdAt: storedTimeOf(row.createdAt) }));
  }

  generationOf(name: SessionName): string | null {
    return this.generation(name);
  }
}
