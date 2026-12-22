/**
 * @param {unknown} value
 * @param {unknown} min
 * @param {unknown} max
 * @returns {number}
 */
export function clampRange(value, min, max) {
  if (typeof value !== "number" || typeof min !== "number" || typeof max !== "number") {
    throw new TypeError("clampRange expects numeric arguments");
  }
  if (!Number.isFinite(value) || !Number.isFinite(min) || !Number.isFinite(max)) {
    throw new RangeError("clampRange expects finite numbers");
  }
  if (min > max) {
    throw new RangeError("min must not exceed max");
  }
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * @param {unknown[]} values
 * @param {unknown} min
 * @param {unknown} max
 */
export function formatSummary(values, min, max) {
  const clamped = values.map((v) => clampRange(v, min, max));
  const total = clamped.reduce((acc, n) => acc + n, 0);
  return {
    count: clamped.length,
    total,
    values: clamped,
  };
}
