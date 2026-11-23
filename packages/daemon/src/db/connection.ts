import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import Database from "better-sqlite3";

/**
 * What one request has seen of SQLite lock contention (workspaces-lchi). An HTTP middleware opens a scope around a request; a
 * connection created with `observeBusy` writes into the scope of the request it is running for. The scope only records: it is
 * the HTTP adapter that decides what a busy request answers (middleware/sqlite-busy.ts). Nothing in the domain reads this.
 */
export interface SqliteBusyScope {
  observed: boolean;
}

const busyScopes = new AsyncLocalStorage<SqliteBusyScope>();

export function runInSqliteBusyScope<T>(scope: SqliteBusyScope, fn: () => T): T {
  return busyScopes.run(scope, fn);
}

/** better-sqlite3 sets `.code` on its SqliteError: SQLITE_BUSY, or an extended SQLITE_BUSY_* (a snapshot that cannot upgrade, a timeout). */
export function isSqliteBusyError(err: unknown): boolean {
  return err instanceof Error && "code" in err && typeof err.code === "string" && (err.code === "SQLITE_BUSY" || err.code.startsWith("SQLITE_BUSY_"));
}

/** Runs `run`; a busy error is reported to the request scope the call runs in, then rethrown unchanged. */
function observed<T>(run: () => T): T {
  try {
    return run();
  } catch (err) {
    const scope = busyScopes.getStore();
    if (scope && isSqliteBusyError(err)) scope.observed = true;
    throw err;
  }
}

type NativeFunction = (this: unknown, ...args: unknown[]) => unknown;

function isNativeFunction(value: unknown): value is NativeFunction {
  return typeof value === "function";
}

/** `fn.apply(thisArg, args)` with the result typed `unknown` (Reflect.apply returns `any`), reporting a busy error as `observed` does. */
function applyObserved(fn: NativeFunction, thisArg: unknown, args: readonly unknown[]): unknown {
  return observed((): unknown => {
    const result: unknown = Reflect.apply(fn, thisArg, args);
    return result;
  });
}

const TRANSACTION_MODES: ReadonlySet<string | symbol> = new Set(["deferred", "immediate", "exclusive"]);

/**
 * A proxy over a better-sqlite3 object that reports a busy error from any method. The native methods check their receiver, so every
 * function is called on the real object; a method that returns the object itself (`pluck()`, `safeIntegers()`) returns the proxy, so
 * observation is kept down a chain. `wrapResult` re-wraps what a method hands out (a prepared statement, a transaction function).
 */
function observeObject<T extends object>(target: T, wrapResult: (member: string | symbol, result: unknown) => unknown): T {
  const proxy: T = new Proxy(target, {
    get(t, prop) {
      const value: unknown = Reflect.get(t, prop, t);
      if (!isNativeFunction(value)) return value;
      return (...args: unknown[]) => {
        const result = applyObserved(value, t, args);
        return result === t ? proxy : wrapResult(prop, result);
      };
    },
  });
  return proxy;
}

function observeTransaction(fn: unknown): unknown {
  if (!isNativeFunction(fn)) return fn;
  // better-sqlite3 defines deferred/immediate/exclusive as non-configurable members of the transaction function, which a Proxy cannot
  // replace, so the observed transaction is a wrapper function that carries its own observed copy of each mode.
  const wrapper = function (this: unknown, ...args: unknown[]): unknown {
    return applyObserved(fn, this, args);
  };
  for (const mode of TRANSACTION_MODES) {
    if (typeof mode !== "string") continue;
    const run: unknown = Reflect.get(fn, mode);
    if (isNativeFunction(run)) {
      Object.defineProperty(wrapper, mode, {
        value: function (this: unknown, ...args: unknown[]): unknown { return applyObserved(run, this, args); },
      });
    }
  }
  return wrapper;
}

function observeStatement(statement: unknown): unknown {
  return typeof statement === "object" && statement !== null ? observeObject(statement, (_member, result) => result) : statement;
}

function observeConnection(db: Database.Database): Database.Database {
  return observeObject(db, (member, result) => {
    if (member === "prepare") return observeStatement(result);
    if (member === "transaction") return observeTransaction(result);
    return result;
  });
}

export interface CreateDbOptions {
  /**
   * Report a SQLITE_BUSY error (another connection holds the write lock past busy_timeout) to the request scope the call runs in.
   * Off by default: a connection created without it is the raw better-sqlite3 object and pays nothing per call.
   */
  observeBusy?: boolean;
}

/**
 * Create a SQLite database connection.
 * Defaults to in-memory for tests. Pass a file path for persistence.
 */
export function createDb(filePath?: string, options?: CreateDbOptions): Database.Database {
  const db = new Database(filePath ?? ":memory:");

  // It holds message bodies, and a dialog answer can be a credential. The WAL and shm files take this mode from the database file.
  if (filePath && filePath !== ":memory:") fs.chmodSync(filePath, 0o600);

  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  return options?.observeBusy ? observeConnection(db) : db;
}
