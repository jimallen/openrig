import type Database from "better-sqlite3";
import { defaultResolveOrchestrator } from "../domain/queue-owner.js";
import type { WaitingRecoveryOwner } from "../domain/queue-waiting.js";

/** Adapter for the existing topology-based recovery-owner lookup. */
export class SqliteWaitingRecoveryOwner implements WaitingRecoveryOwner {
  constructor(private readonly db: Database.Database) {}
  sharesConnectionWith(handle: unknown): boolean { return handle === this.db; }
  resolve(destinationSession: string): string | null { return defaultResolveOrchestrator(this.db, destinationSession); }
}
