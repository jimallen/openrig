import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { expect, it } from "vitest";

it("has one production constructor and one composition-root call for the startup reader pair", () => {
  const root = path.resolve(import.meta.dirname, "../../..");
  const files = execFileSync("git", ["ls-files", "packages"], { cwd: root, encoding: "utf8" }).trim().split("\n").filter((file) => /^packages\/[^/]+\/src\/.*\.[cm]?[jt]sx?$/.test(file));
  expect(files.length).toBeGreaterThan(0);
  const constructors: string[] = [];
  const factoryCalls: string[] = [];
  for (const file of files) {
    const text = readFileSync(path.join(root, file), "utf8");
    for (const match of text.matchAll(/\bnew\s+Sqlite(?:SeatStartupRecords|StartupRigNames|CeremonyEvidence)\s*\(/g)) constructors.push(`${file}:${match[0]}`);
    for (const match of text.matchAll(/\bsqliteStartupReadPorts\s*\(/g)) {
      if (file.endsWith("/adapters/sqlite-startup-read-ports.ts") && text.slice(Math.max(0, match.index - 20), match.index).includes("function ")) continue;
      factoryCalls.push(file);
    }
  }
  console.log(`startup reader census population=${files.length} constructors=${constructors.length} calls=${factoryCalls.length}`);
  expect(constructors).toEqual([
    "packages/daemon/src/adapters/sqlite-startup-read-ports.ts:new SqliteSeatStartupRecords(",
    "packages/daemon/src/adapters/sqlite-startup-read-ports.ts:new SqliteStartupRigNames(",
    "packages/daemon/src/adapters/sqlite-startup-read-ports.ts:new SqliteCeremonyEvidence(",
  ]);
  expect(factoryCalls).toEqual(["packages/daemon/src/startup.ts"]);
});
