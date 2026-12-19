// SQLite transactional adapter and composition for `OperatorResumeTokenService` (workspaces-43k2.32 F207, F216).
// Runs `SessionRecords` lookup, holder check, `writeResumeToken` (kept solely in SqliteSessionRecords),
// and `appendEventInTransaction` inside one SQLite transaction on the shared connection so the token write
// and its mandatory FR-5 `session.resume_token_set` event commit together or neither does.

import type Database from "better-sqlite3";
import type { EventBus } from "../domain/event-bus.js";
import {
  OperatorResumeTokenService,
  type OperatorResumeTokenSetEvent,
  type OperatorResumeTokenStore,
  type OperatorResumeTokenTransaction,
} from "../domain/operator-resume-token.js";
import type { ResumeType } from "../domain/resume-token-validation.js";
import type { SessionRecords } from "../domain/session-records.js";
import { findResumeTokenHoldersElsewhere } from "../domain/resume-identity.js";
import type { ComposedRigRepository } from "./compose-rig-repository.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";
import {
  appendEventInTransaction,
  sqliteConnectionForEventBus,
  sqliteDbForEventLog,
} from "./sqlite-rig-event-log.js";

export class SqliteOperatorResumeTokenStore implements OperatorResumeTokenStore {
  private readonly db: Database.Database;
  private readonly sessionRecords: SessionRecords;

  constructor(db: Database.Database, sessionRecords: SessionRecords) {
    if (!sqliteConnectionOf(sessionRecords).sharesConnectionWith(db)) {
      throw new Error("SqliteOperatorResumeTokenStore: sessionRecords must share the same database connection");
    }
    this.db = db;
    this.sessionRecords = sessionRecords;
  }

  runAtomic<T>(fn: (tx: OperatorResumeTokenTransaction) => T): T {
    const tx: OperatorResumeTokenTransaction = {
      findResumeContextByName: (sessionName: string) =>
        this.sessionRecords.findResumeContextByName(sessionName),
      resumeTokenHoldersElsewhere: (sessionId: string, resumeType: ResumeType, token: string) =>
        findResumeTokenHoldersElsewhere(this.sessionRecords, sessionId, resumeType, token),
      writeResumeToken: (
        sessionId: string,
        resumeType: ResumeType,
        token: string,
        provenance: "operator",
        options: { allowHeldByOtherSeat: boolean },
      ) => this.sessionRecords.writeResumeToken(sessionId, resumeType, token, provenance, options),
      appendAuditEvent: (event: OperatorResumeTokenSetEvent) =>
        appendEventInTransaction(this.db, event),
    };
    return this.db.transaction(() => fn(tx))();
  }
}

export interface OperatorResumeTokenCompositionDeps {
  sessionRecords: SessionRecords;
  eventBus: EventBus;
}

/** Compose `OperatorResumeTokenService` on the rig repository's single SQLite connection. */
export function composeOperatorResumeTokenService(
  rig: ComposedRigRepository,
  deps: OperatorResumeTokenCompositionDeps,
): OperatorResumeTokenService {
  const db = sqliteDbForEventLog(deps.eventBus.eventLog);
  if (!db) {
    throw new Error("OperatorResumeTokenService: eventBus must be backed by a SqliteRigEventLog");
  }
  if (!rig.connection.isConnectionSharedBy(sqliteConnectionForEventBus(deps.eventBus))) {
    throw new Error("OperatorResumeTokenService: eventBus must share the rig repository's db handle");
  }
  if (!rig.connection.isConnectionSharedBy(sqliteConnectionOf(deps.sessionRecords))) {
    throw new Error("OperatorResumeTokenService: sessionRecords must share the rig repository's db handle");
  }
  return new OperatorResumeTokenService(
    new SqliteOperatorResumeTokenStore(db, deps.sessionRecords),
    deps.eventBus,
  );
}
