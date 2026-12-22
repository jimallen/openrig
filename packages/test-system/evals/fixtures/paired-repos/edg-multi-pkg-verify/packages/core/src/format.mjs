/**
 * @param {string[]} headers
 * @param {ReadonlyArray<ReadonlyArray<unknown>>} rows
 * @returns {string}
 */
export function formatTable(headers, rows) {
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...rows.map((r) => String(r[i] ?? "").length)),
  );
  /** @param {ReadonlyArray<unknown>} cells */
  const renderRow = (cells) =>
    cells.map((cell, i) => String(cell ?? "").padEnd(widths[i] ?? 0)).join(" | ");
  const divider = widths.map((w) => "-".repeat(w)).join("-+-");
  return [renderRow(headers), divider, ...rows.map(renderRow)].join("\n");
}
