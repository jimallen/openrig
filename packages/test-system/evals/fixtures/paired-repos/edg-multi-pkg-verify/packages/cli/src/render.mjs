import { formatTable } from "../../core/src/format.mjs";

/**
 * @param {ReadonlyArray<{ name: string, ok: boolean }>} items
 * @returns {string}
 */
export function renderStatus(items) {
  const rows = items.map((item) => [item.name, item.ok ? "PASS" : "FAIL"]);
  return formatTable(["Check", "State"], rows);
}
