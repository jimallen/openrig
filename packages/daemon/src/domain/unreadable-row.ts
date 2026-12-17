// OF-117: the explicit "this saved row cannot be read" answer for a row a DECISION or a listing rests on.
//
// stored-json.ts (OF-51) reads a damaged display column as ABSENT, which is wrong where a decision rests on the value:
// a queue item whose `tags` are damaged is not an item with no tags (the gate roles, the health-traffic exclusion, the
// recovery links all live there). Those readers used to call `JSON.parse` bare, so one damaged column ended in a
// SyntaxError, which every route answered as HTTP 500, for every row that shared the table.
//
// A reader that meets a damaged column now does one of two named things, never a bare throw and never "absent":
//   - REFUSE: throws UnreadableRowError, which names the table, the row and the damaged columns. A route that does not
//     catch it answers 422 `saved_row_unreadable` (mapped in middleware/json-body-error.ts through the app's onError); a loop that
//     walks many rows names the row and moves on.
//   - MARK (listings only): the row is served with the damaged columns read as empty AND `unreadable: [columns]` on it, so
//     the rows beside it are served and the damaged one is named, as node-inventory.ts does for the node row (OF-45).
//
// For columns the daemon wrote itself. Operator-authored files and request bodies keep their own errors.

/** A saved row that a decision rests on has a column that is not what the daemon wrote. */
export class UnreadableRowError extends Error {
  readonly table: string;
  readonly rowId: string;
  readonly columns: readonly string[];
  readonly code = "saved_row_unreadable";
  constructor(table: string, rowId: string, columns: readonly string[]) {
    super(`Saved ${table} row ${rowId} is damaged: ${columns.join(", ")} ${columns.length === 1 ? "is" : "are"} not readable JSON. Repair or remove the row.`);
    this.table = table;
    this.rowId = rowId;
    this.columns = columns;
    this.name = "UnreadableRowError";
  }
}

export function isUnreadableRowError(error: unknown): error is UnreadableRowError {
  return error instanceof UnreadableRowError;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Collects the damaged columns of ONE row while it is read, then either refuses (throws) or hands the names to the caller. */
export class RowColumnReader {
  private readonly table: string;
  private readonly rowId: string;
  private readonly damaged: string[] = [];
  constructor(table: string, rowId: string) {
    this.table = table;
    this.rowId = rowId;
  }

  /** Parses `text` (null/empty -> `null`). A damaged column is recorded and reads as `null`. */
  json(column: string, text: string | null | undefined): unknown {
    if (text === null || text === undefined || text === "") return null;
    try {
      return JSON.parse(text);
    } catch {
      this.damaged.push(column);
      return null;
    }
  }

  /** For a column the row cannot exist without: missing, empty and a literal JSON `null` are damage too. */
  required(column: string, text: string | null | undefined): unknown {
    const value = this.json(column, text);
    if (value === null && !this.damaged.includes(column)) this.damaged.push(column);
    return value;
  }

  /** Like `json`, but the parsed value must be a plain JSON object; anything else is damage. */
  object(column: string, text: string | null | undefined): Record<string, unknown> | null {
    const value = this.json(column, text);
    if (value === null) return null;
    if (isPlainObject(value)) return value;
    if (!this.damaged.includes(column)) this.damaged.push(column);
    return null;
  }

  /** Like `json`, but the parsed value must satisfy `decode`; a shape mismatch is recorded as damage and reads as `null`. */
  decoded<T>(column: string, text: string | null | undefined, decode: (value: unknown) => T | null): T | null {
    const value = this.json(column, text);
    if (value === null) return null;
    const parsed = decode(value);
    if (parsed !== null) return parsed;
    if (!this.damaged.includes(column)) this.damaged.push(column);
    return null;
  }

  /** Like `required`, but the parsed value must also satisfy `decode`; missing, empty, null, unparsable, or shape mismatch are damage. */
  requiredDecoded<T>(column: string, text: string | null | undefined, decode: (value: unknown) => T | null): T | null {
    const value = this.required(column, text);
    if (value === null) return null;
    const parsed = decode(value);
    if (parsed !== null) return parsed;
    if (!this.damaged.includes(column)) this.damaged.push(column);
    return null;
  }

  /** Like `json`, but the parsed value must be a list of strings (tags); anything else is damage. */
  strings(column: string, text: string | null | undefined): string[] | null {
    const value = this.json(column, text);
    if (value === null) return null;
    if (Array.isArray(value) && value.every((item) => typeof item === "string")) return value;
    this.damaged.push(column);
    return null;
  }

  /** A column holding one value of a closed vocabulary (null/undefined -> `null`). A value outside it is recorded as
   *  damage and reads as `null`, as a damaged JSON column does (OF-179 F5). */
  oneOf<T extends string>(column: string, values: readonly T[], raw: string | null | undefined): T | null {
    if (raw === null || raw === undefined) return null;
    if ((values as readonly string[]).includes(raw)) return raw as T;
    this.damaged.push(column);
    return null;
  }

  /** The columns found damaged so far, in the order read. */
  get unreadable(): string[] {
    return [...this.damaged];
  }

  /** Refuse: throws when any column read through this reader was damaged. */
  refuseIfDamaged(): void {
    if (this.damaged.length > 0) throw new UnreadableRowError(this.table, this.rowId, this.damaged);
  }
}
