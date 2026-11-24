// workspaces-pocg.9.7 U12c-4b: the activity routes read the Session aggregate's port from the request context ("sessionRecords", as server.ts sets it). A route test that builds its own Hono
// app mounts this middleware before the routes, so the fixture carries no cast escape (the daemon test cast baseline only shrinks).
import type { MiddlewareHandler } from "hono";
import { randomUUID } from "node:crypto";
import { InMemoryLaunchLedger, LaunchGenerations } from "../../src/domain/launch-ledger.js";
import type { SessionRecords } from "../../src/domain/session-records.js";

/** `launches` is the in-flight launch ledger's service the hook route reads ("launchGenerations", as server.ts sets it); a test whose launcher shares the ledger passes that launcher's instance. */
export function sessionRecordsContext(records: SessionRecords, launches: LaunchGenerations = new LaunchGenerations({ records, ledger: new InMemoryLaunchLedger(), ids: { next: () => randomUUID() } })): MiddlewareHandler {
  return async (c, next) => {
    c.set("sessionRecords", records);
    c.set("launchGenerations", launches);
    await next();
  };
}
