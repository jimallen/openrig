/** Require a fixture value so a missing result fails at its point of use. */
export function must<T>(value: T | null | undefined): T {
  if (value === null || value === undefined) throw new Error("Expected a fixture value");
  return value;
}
