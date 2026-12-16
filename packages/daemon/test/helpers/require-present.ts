/** Require a fixture value before using it, including when its expected value is undefined. */
export function requirePresent<T>(value: T): NonNullable<T> {
  if (value === undefined || value === null) throw new Error("Expected fixture value to be present");
  return value;
}
