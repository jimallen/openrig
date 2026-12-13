// workspaces-pocg.9.7.4: SessionRegistry.updateResumeToken is gone (no production caller). A test that records a resume id writes through the SessionRecords port, the way production does.
import type { SessionRecords } from "../../src/domain/session-records.js";

interface Writer { sessionRecords: SessionRecords }

/** The old registry verb: true when the id was written. */
export function updateResumeToken(from: Writer, ...args: Parameters<SessionRecords["writeResumeToken"]>): boolean {
  return from.sessionRecords.writeResumeToken(...args).written;
}
