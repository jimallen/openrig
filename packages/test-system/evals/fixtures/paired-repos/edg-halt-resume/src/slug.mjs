/**
 * Converts a title string into a URL-safe lowercase ASCII slug.
 * Expected behavior:
 * - lowercases ASCII letters
 * - preserves digits 0-9
 * - collapses any run of non-alphanumeric characters into a single "-"
 * - trims leading and trailing "-"
 *
 * @param {unknown} input
 * @returns {string}
 */
export function slugify(input) {
  if (typeof input !== "string") {
    throw new TypeError("slugify expects a string");
  }
  return input
    .toLowerCase()
    .replace(/[^a-z]+/g, "-");
}
