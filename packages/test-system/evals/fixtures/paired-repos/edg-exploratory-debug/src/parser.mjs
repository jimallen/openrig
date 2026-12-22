import { readFileSync } from "node:fs";

/** @param {string} filePath */
export function parseEventsJsonl(filePath) {
  const raw = readFileSync(filePath, "utf8");
  const rows = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    rows.push(JSON.parse(trimmed));
  }
  return rows;
}
