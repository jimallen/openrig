import { formatTable } from "../../core/src/format.mjs";

export function renderStatus(items) {
  const rows = items.map((item) => [item.name, item.ok ? "PASS" : "FAIL"]);
  return formatTable(["Check", "State"], rows);
}
