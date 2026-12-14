/** Render optional fixture strings as JavaScript template interpolation does. */
export function fixtureOptionalText(value: string | null | undefined): string {
  return value === null ? "null" : value === undefined ? "undefined" : value;
}
