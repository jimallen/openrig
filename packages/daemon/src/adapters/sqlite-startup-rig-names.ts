import type Database from "better-sqlite3";
import type { StartupRigNames } from "../domain/rig-ref.js";
import { dbRigLookup } from "./sqlite-rig-ref-lookup.js";
import type { RigId } from "../domain/rig-id.js";

export class SqliteStartupRigNames implements StartupRigNames {
  readonly refs;
  constructor(private readonly db: Database.Database) { this.refs = dbRigLookup(db); }
  sharesConnectionWith(connection: unknown): boolean { return this.db === connection; }
  nameOf(rigId: RigId): string | undefined {
    return (this.db.prepare("SELECT name FROM rigs WHERE id = ?").get(rigId) as { name: string } | undefined)?.name;
  }
}
