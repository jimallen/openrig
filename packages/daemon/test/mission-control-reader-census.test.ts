// workspaces-pocg.19 (U2c of pocg.9): no domain file outside the mission-control adapter queries mission_control_actions. The review gatherer and the slice
// detail projector used to read the table with raw SQL; they now ask question-family methods on the anchor aggregate's reader port (MissionControlActionQuestions)
// and the SQLite adapter holds the table name. This is the census that fails if any domain file holds the name in code again. Comments are not code (a header
// may still say what table a port stands over), so the scan reads each file with its comments removed; strings, SQL text and identifiers all count.
import fs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = nodePath.resolve(fileURLToPath(new URL("../src/", import.meta.url)));
const TABLE = "mission_control_actions";

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = nodePath.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : entry.name.endsWith(".ts") ? [full] : [];
  });
}
const rel = (file: string) => nodePath.relative(SRC, file).split(nodePath.sep).join("/");
/** A file's code: block comments and whole-line comments removed (a trailing `// ...` after code stays, which only makes the scan stricter). */
const code = (text: string): string => text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

describe("pocg.19: the domain holds no mission_control_actions query", () => {
  const domainFiles = walk(nodePath.join(SRC, "domain"));

  it("scans every domain file (the population is printed, so a clean zero is not a wrong filter)", () => {
    expect(domainFiles.length).toBeGreaterThan(300);
    expect(domainFiles.map(rel)).toContain("domain/review/gather.ts");
    expect(domainFiles.map(rel)).toContain("domain/slices/slice-detail-projector.ts");
  });

  it("no domain file holds the table name in code", () => {
    const holders = domainFiles.filter((file) => code(fs.readFileSync(file, "utf8")).includes(TABLE)).map(rel);
    expect(holders).toEqual([]);
  });

  it("positive control: the adapters do hold it, and so would a domain file that did (the scan sees the name)", () => {
    expect(code(fs.readFileSync(nodePath.join(SRC, "adapters/sqlite-mission-control-audit-search.ts"), "utf8"))).toContain(TABLE);
    expect(code(`const q = "SELECT 1 FROM ${TABLE}";`)).toContain(TABLE);
    expect(code(`// ${TABLE} in a comment\n/* ${TABLE} */\nconst x = 1;`)).not.toContain(TABLE);
  });

  it("the two readers are handed the port by the composition root", () => {
    const startup = fs.readFileSync(nodePath.join(SRC, "startup.ts"), "utf8");
    expect(startup).toMatch(/new SliceDetailProjector\(\{[\s\S]{0,200}actionQuestions/);
    expect(startup).toMatch(/new ReviewGatherer\(\{[\s\S]{0,300}actionQuestions/);
  });
});
