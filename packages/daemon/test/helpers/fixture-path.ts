/** Prefix the inherited PATH using JavaScript's original undefined spelling. */
export function fixturePath(prefix: string, separator: string, inherited: string | undefined): string {
  return `${prefix}${separator}${inherited ?? "undefined"}`;
}
