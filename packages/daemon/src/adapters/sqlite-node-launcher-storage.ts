import type Database from "better-sqlite3";
import type { NodeLauncherStorage } from "../domain/node-launcher.js";

export class SqliteNodeLauncherStorage implements NodeLauncherStorage {
  constructor(private readonly db: Database.Database) {}

  sharesConnectionWith(handle: unknown): boolean {
    return handle === this.db;
  }

  isConnectionSharedBy(peer: { sharesConnectionWith(handle: unknown): boolean }): boolean {
    return peer.sharesConnectionWith(this.db);
  }

  runInTransaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}
