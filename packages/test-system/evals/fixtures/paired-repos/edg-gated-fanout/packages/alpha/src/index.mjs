/**
 * @param {number[]} values
 * @returns {number}
 */
export function sum(values) {
  return values.reduce((acc, v) => acc + v, 0);
}
