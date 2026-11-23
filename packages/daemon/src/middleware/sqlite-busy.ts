import type { MiddlewareHandler } from "hono";
import { runInSqliteBusyScope, type SqliteBusyScope } from "../db/connection.js";

/**
 * The one place the app decides what a write that waited out SQLite's busy_timeout answers (workspaces-lchi).
 *
 * Another connection held the write lock for longer than the wait, and the route that met it may have caught the error and
 * answered its own 500 (many routes do, with their own code and message). A connection created with `observeBusy` records the
 * busy error in the scope this middleware opens for the request; afterwards the answer is judged here, once, for every route:
 *   - a 5xx answer of a request that saw a busy error becomes 503 `database_busy`, retryable, with `Retry-After`;
 *   - a 5xx answer of a request that saw none stays as it is, and a 2xx/3xx/4xx answer is never touched (a route that met the
 *     busy error and answered something else on purpose keeps that answer).
 * It only reads what the connection recorded; the domain neither knows about it nor imports it.
 */
export const upgradeBusyToRetryable: MiddlewareHandler = async (c, next) => {
  const scope: SqliteBusyScope = { observed: false };
  await runInSqliteBusyScope(scope, next);
  if (scope.observed && c.res.status >= 500) {
    c.res = c.json(
      { error: "database_busy", retryable: true, message: "The database is busy: another writer held its lock past the wait. The request may or may not have taken effect; retry it only if repeating it is safe (idempotent)." },
      503,
      { "Retry-After": "1" },
    );
  }
};
