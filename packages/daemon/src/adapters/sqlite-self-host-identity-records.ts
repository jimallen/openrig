import type Database from "better-sqlite3";
import type { SelfHostIdentity, SelfHostIdentityRecords } from "../domain/self-host-identity-records.js";
import { storedTimeOf, type Instant } from "../domain/time-values.js";

// workspaces-pocg.10.6: the SQLite side of the SelfHostIdentityRecords port (migration 059 `self_host_identity`, the singleton row).
// Each write is one statement, its own implicit transaction; the SQL is what seat-identity-store.ts#SelfHostIdentityStore ran.

interface Row {
  host_id: string;
  minted_at: string;
  reconciled_at: string;
}

/** The read side only, for a process that opens the daemon's database without the daemon (the CLI's origin read, workspaces-c09x):
 *  the record, or null when there is none or the database has no table for it. The SQL stays in this adapter. */
export function readSelfHostIdentity(db: Database.Database): SelfHostIdentity | null {
  return new SqliteSelfHostIdentityRecords(db).current();
}

export class SqliteSelfHostIdentityRecords implements SelfHostIdentityRecords {
  constructor(private readonly db: Database.Database) {}

  current(): SelfHostIdentity | null {
    try {
      const row = this.db.prepare(
        "SELECT host_id, minted_at, reconciled_at FROM self_host_identity WHERE singleton = 1",
      ).get() as Row | undefined;
      return row
        ? { hostId: row.host_id, mintedAt: storedTimeOf(row.minted_at, "self_host_identity.minted_at"), reconciledAt: storedTimeOf(row.reconciled_at, "self_host_identity.reconciled_at") }
        : null;
    } catch {
      return null;
    }
  }

  mint(hostId: string, at: Instant): SelfHostIdentity {
    this.db.prepare(
      "INSERT INTO self_host_identity (singleton, host_id, minted_at, reconciled_at) VALUES (1, ?, ?, ?)",
    ).run(hostId, at, at);
    return { hostId, mintedAt: { at, text: at }, reconciledAt: { at, text: at } };
  }

  markReconciled(at: Instant): void {
    this.db.prepare(
      "UPDATE self_host_identity SET reconciled_at = ? WHERE singleton = 1",
    ).run(at);
  }
}
