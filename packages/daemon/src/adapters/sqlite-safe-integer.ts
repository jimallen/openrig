/** A SQLite integer that cannot be represented without rounding in the domain. */
export class SqliteNumericUnavailableError extends Error {
  readonly code = "stored_numeric_unavailable";
  constructor(field: string) {
    super(`stored_numeric_unavailable: ${field}`);
    this.name = "SqliteNumericUnavailableError";
  }
}

export function safeSqliteInteger(value: unknown, field: string): number {
  if (typeof value === "bigint") {
    if (value > BigInt(Number.MAX_SAFE_INTEGER) || value < BigInt(Number.MIN_SAFE_INTEGER)) {
      throw new SqliteNumericUnavailableError(field);
    }
    return Number(value);
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new SqliteNumericUnavailableError(field);
  return value;
}
