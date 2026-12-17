import type Database from "better-sqlite3";
import { SnapshotCapturer, type SnapshotCapturerDeps } from "../domain/agent-images/snapshot-capturer.js";
import type { SessionNameLookup } from "../domain/session-name-lookup.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

export interface SnapshotCapturerCompositionDeps extends SnapshotCapturerDeps {
  db: Database.Database;
  sessionNames: SessionNameLookup;
}

/**
 * Composes `SnapshotCapturer` over one SQLite connection, verifying `sessionNames` and `resumeFacts`
 * share `db` at the composition edge so the domain capturer holds no `better-sqlite3` handle.
 */
export function composeSnapshotCapturer(deps: SnapshotCapturerCompositionDeps): SnapshotCapturer {
  if (!sqliteConnectionOf(deps.sessionNames).sharesConnectionWith(deps.db)) throw new Error("SnapshotCapturer: session names must share the same database connection");
  if (!sqliteConnectionOf(deps.resumeFacts).sharesConnectionWith(deps.db)) throw new Error("SnapshotCapturer: resume facts must share the same database connection");
  return new SnapshotCapturer({
    resumeFacts: deps.resumeFacts,
    agentImageLibrary: deps.agentImageLibrary,
    targetRoot: deps.targetRoot,
    clock: deps.clock,
  });
}
