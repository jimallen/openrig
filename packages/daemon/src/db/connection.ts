import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import Database from "better-sqlite3";
import { storedInstantMs } from "../domain/time-values.js";

/** Register `stored_instant_ms(text)`, storedInstantMs in SQL (epoch ms, NULL when unreadable), on a connection to the daemon's own
 *  database. Every factory of such a connection calls it, the read-only ones included (workspaces-6tqw), so a query ordering by a stored
 *  instant runs on whichever handle reads it. */
export function registerStoredInstantMs(db: Database.Database): void {
  db.function("stored_instant_ms", { deterministic: true }, (value: unknown) => storedInstantMs(typeof value === "string" ? value : null));
}

/**
 * What one request has seen of SQLite lock contention (workspaces-lchi). An HTTP middleware opens a scope around a request; a
 * connection created with `observeBusy` writes into the scope of the request it is running for. The scope only records: it is
 * the HTTP adapter that decides what a busy request answers (middleware/sqlite-busy.ts). Nothing in the domain reads this.
 */
export interface SqliteBusyScope {
  observed: boolean;
}

const busyScopes: AsyncLocalStorage<SqliteBusyScope> = new AsyncLocalStorage();

export function runInSqliteBusyScope<T>(scope: SqliteBusyScope, fn: () => T): T {
  return busyScopes.run(scope, fn);
}

/** better-sqlite3 sets `.code` on its SqliteError: SQLITE_BUSY, or an extended SQLITE_BUSY_* (a snapshot that cannot upgrade, a timeout). */
export function isSqliteBusyError(err: unknown): err is Error {
  return err instanceof Error && "code" in err && typeof err.code === "string" && (err.code === "SQLITE_BUSY" || err.code.startsWith("SQLITE_BUSY_"));
}

/**
 * How many SQLITE_BUSY errors one connection has raised since the daemon started (workspaces-eebq, from the br14 analysis): the
 * measurement that says whether write contention happens in production. It counts errors, not requests: a transaction the domain
 * retries (inbox-handler) counts once per busy error, and an error raised outside any request (a timer) counts too. Read-only to
 * everything but the connection that owns it; the HTTP edge only reads `snapshot()`.
 */
export class SqliteBusyCounter {
  private readonly now: () => Date;
  private count = 0;
  private lastAt: string | null = null;

  constructor(now: () => Date = () => new Date()) {
    this.now = now;
  }

  record(): void {
    this.count += 1;
    this.lastAt = this.now().toISOString();
  }

  snapshot(): { count: number; lastAt: string | null } {
    return { count: this.count, lastAt: this.lastAt };
  }
}

/** What an observed connection does with a busy error it saw: mark the request scope it ran in, and count it. */
type BusyReport = (err: unknown) => void;

function busyReporter(counter: SqliteBusyCounter | undefined): BusyReport {
  // One error propagates through every observed layer it crosses (the statement that raised it, then the transaction function around it):
  // it is one event, counted once. Measured on a private daemon: a write under a held lock counted 2 before this.
  const seen: WeakSet<object> = new WeakSet();
  return (err) => {
    if (!isSqliteBusyError(err)) return;
    if (seen.has(err)) return;
    seen.add(err);
    const scope = busyScopes.getStore();
    if (scope) scope.observed = true;
    counter?.record();
  };
}

/** Runs `run`; a busy error is reported (to the request scope the call runs in, and to the counter), then rethrown unchanged. */
function observed<T>(run: () => T, report: BusyReport): T {
  try {
    return run();
  } catch (err) {
    report(err);
    throw err;
  }
}

type NativeFunction = (this: unknown, ...args: unknown[]) => unknown;

function isNativeFunction(value: unknown): value is NativeFunction {
  return typeof value === "function";
}

/** `fn.apply(thisArg, args)` with the result typed `unknown` (Reflect.apply returns `any`), reporting a busy error as `observed` does. */
function applyObserved(fn: NativeFunction, thisArg: unknown, args: readonly unknown[], report: BusyReport): unknown {
  return observed((): unknown => {
    const result: unknown = Reflect.apply(fn, thisArg, args);
    return result;
  }, report);
}

const TRANSACTION_MODES: ReadonlySet<string | symbol> = new Set(["deferred", "immediate", "exclusive"]);

/**
 * A proxy over a better-sqlite3 object that reports a busy error from any method. The native methods check their receiver, so every
 * function is called on the real object; a method that returns the object itself (`pluck()`, `safeIntegers()`) returns the proxy, so
 * observation is kept down a chain. `wrapResult` re-wraps what a method hands out (a prepared statement, a transaction function).
 */
function observeObject<T extends object>(target: T, report: BusyReport, wrapResult: (member: string | symbol, result: unknown) => unknown): T {
  const proxy: T = new Proxy(target, {
    get(t, prop) {
      const value: unknown = Reflect.get(t, prop, t);
      if (!isNativeFunction(value)) return value;
      return (...args: unknown[]) => {
        const result = applyObserved(value, t, args, report);
        return result === t ? proxy : wrapResult(prop, result);
      };
    },
  });
  return proxy;
}

function observeTransaction(fn: unknown, report: BusyReport): unknown {
  if (!isNativeFunction(fn)) return fn;
  // better-sqlite3 defines deferred/immediate/exclusive as non-configurable members of the transaction function, which a Proxy cannot
  // replace, so the observed transaction is a wrapper function that carries its own observed copy of each mode.
  const wrapper = function (this: unknown, ...args: unknown[]): unknown {
    return applyObserved(fn, this, args, report);
  };
  for (const mode of TRANSACTION_MODES) {
    if (typeof mode !== "string") continue;
    const run: unknown = Reflect.get(fn, mode);
    if (isNativeFunction(run)) {
      Object.defineProperty(wrapper, mode, {
        value: function (this: unknown, ...args: unknown[]): unknown { return applyObserved(run, this, args, report); },
      });
    }
  }
  return wrapper;
}

function observeStatement(statement: unknown, report: BusyReport): unknown {
  return typeof statement === "object" && statement !== null ? observeObject(statement, report, (_member, result) => result) : statement;
}

function observeConnection(db: Database.Database, counter: SqliteBusyCounter | undefined): Database.Database {
  const report = busyReporter(counter);
  return observeObject(db, report, (member, result) => {
    if (member === "prepare") return observeStatement(result, report);
    if (member === "transaction") return observeTransaction(result, report);
    return result;
  });
}

export interface CreateDbOptions {
  /**
   * Report a SQLITE_BUSY error (another connection holds the write lock past busy_timeout) to the request scope the call runs in.
   * Off by default: a connection created without it is the raw better-sqlite3 object and pays nothing per call.
   */
  observeBusy?: boolean;
  /** Also count every SQLITE_BUSY error this connection raises (implies observation). The caller owns the counter and reads it. */
  busyCounter?: SqliteBusyCounter;
}

/**
 * Create a SQLite database connection.
 * Defaults to in-memory for tests. Pass a file path for persistence.
 */
export function createDb(filePath?: string, options?: CreateDbOptions): Database.Database {
  const db = new Database(filePath ?? ":memory:");
  registerStoredInstantMs(db);

  // It holds message bodies, and a dialog answer can be a credential. The WAL and shm files take this mode from the database file.
  if (filePath && filePath !== ":memory:") fs.chmodSync(filePath, 0o600);

  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  return options?.observeBusy || options?.busyCounter ? observeConnection(db, options.busyCounter) : db;
}
