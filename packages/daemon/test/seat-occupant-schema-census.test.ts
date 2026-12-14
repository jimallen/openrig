import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

it("has one tenure conversation schema probe, owned by session records", () => {
  const root = fileURLToPath(new URL("../src", import.meta.url));
  const paths = readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".ts"))
    .map((entry) => join(entry.parentPath, entry.name));
  const sites = paths.flatMap((path) => {
    const matches = readFileSync(path, "utf8").match(/table_info\s*\(\s*occupant_tenures\s*\)/gi) ?? [];
    return matches.map(() => path.slice(root.length + 1));
  });
  console.log(`occupant tenure schema probes: ${String(sites.length)}`);
  expect(sites).toEqual(["adapters/sqlite-session-records.ts"]);
});
