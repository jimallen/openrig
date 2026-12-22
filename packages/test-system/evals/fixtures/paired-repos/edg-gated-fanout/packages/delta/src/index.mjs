/**
 * @param {unknown} value
 * @param {number} width
 * @returns {string}
 */
export function pad(value, width) {
  return String(value).padStart(width, "0");
}
