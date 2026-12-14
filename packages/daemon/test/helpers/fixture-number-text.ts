/** Render optional process or timing numbers in fixture diagnostics. */
export function fixtureNumberText(value: number | null | undefined): string {
  return value === null ? "null" : value === undefined ? "undefined" : String(value);
}
