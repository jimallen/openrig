import type { NativeInboxDeps } from "../domain/claude-native-inbox.js";
import { sqliteConnectionForEventLog } from "./sqlite-rig-event-log.js";
import { sqliteConnectionOf } from "./sqlite-connection-identity.js";

/** Preserve the native inbox's same-connection guards at its composition boundary. */
export function assertNativeInboxConnections(db: object, ports: Pick<NativeInboxDeps, "sessionNames" | "eventLog" | "outbox">): void {
  if (!sqliteConnectionOf(ports.sessionNames).sharesConnectionWith(db)) throw new Error("ClaudeNativeInbox: session names must read the same database connection as db");
  if (!sqliteConnectionForEventLog(ports.eventLog).sharesConnectionWith(db)) throw new Error("ClaudeNativeInbox: the event log must write through the same database connection as the inbox's own (db)");
  if (!sqliteConnectionOf(ports.outbox).sharesConnectionWith(db)) throw new Error("ClaudeNativeInbox requires an OutboxCustody bound to the SAME database connection as deps.db: a split DB breaks the atomic native send");
}
