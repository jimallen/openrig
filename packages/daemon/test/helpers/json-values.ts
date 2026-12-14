// Runtime narrowing for values a test reads back untyped (a JSON response body, a SQLite row): each function checks the value's shape and
// throws, naming what it expected, instead of asserting a type the value may not have. An object keeps its keys in their own order.

function describe(value: unknown): string {
  return value === undefined ? "undefined" : JSON.stringify(value);
}

/** The value as a plain object (not null, not an array), its keys in their own order. */
export function objectOf(value: unknown, what = "value"): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new TypeError(`${what} is not an object: ${describe(value)}`);
  return Object.fromEntries(Object.entries(value));
}

/** The value as an array. */
export function arrayOf(value: unknown, what = "value"): unknown[] {
  if (!Array.isArray(value)) throw new TypeError(`${what} is not an array: ${describe(value)}`);
  return value;
}

/** The value as an array of plain objects. */
export function objectsOf(value: unknown, what = "value"): Record<string, unknown>[] {
  return arrayOf(value, what).map((item, i) => objectOf(item, `${what}[${String(i)}]`));
}

/** The value as a string. */
export function stringOf(value: unknown, what = "value"): string {
  if (typeof value !== "string") throw new TypeError(`${what} is not a string: ${describe(value)}`);
  return value;
}
