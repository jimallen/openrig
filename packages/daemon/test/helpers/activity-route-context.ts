// workspaces-pocg.9.7 U12c-4b: the activity routes read the Session aggregate's port from the request context ("sessionRecords", as server.ts sets it). A route test that builds its own Hono
// app mounts this middleware before the routes, so the fixture carries no cast escape (the daemon test cast baseline only shrinks).
import type { MiddlewareHandler } from "hono";
import type { SessionRecords } from "../../src/domain/session-records.js";

export function sessionRecordsContext(records: SessionRecords): MiddlewareHandler {
  return async (c, next) => {
    c.set("sessionRecords", records);
    await next();
  };
}
