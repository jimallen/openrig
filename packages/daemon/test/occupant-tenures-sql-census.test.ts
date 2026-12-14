// workspaces-pocg.9.7 U12c-3: who reads the occupant_tenures table in SQL. The SessionRecords port answers the tenure questions (current tenure, generation registered on a
// seat, the generation behind a session name, mint); every other string in production code that names the table is a JOIN or subquery reader in some other bounded context
// (delivery guard, context monitor, classifier occupants, shadow capture, telemetry...). They are U12d's and the topology units' to move behind their own ports. Until then the census
// only falls: a file may hold no more SQL strings naming the table than listed, and a file that holds fewer must lower its line. The port's adapter and the registry (whose copy
// U12c-6 deletes) are listed like the rest; migrations are excluded (they define the table).
//
// Instrument: the TypeScript AST over every .ts under packages/*/src (declaration files, node_modules, dist skipped): string and template literals whose text contains the
// table name as a whole word. Comments are not literals, so prose mentions do not count. Each row is `file: literals`.
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const PACKAGES = fileURLToPath(new URL("../..", import.meta.url));
const TABLE = /\boccupant_tenures\b/;

/** SQL strings naming the table, per production file. Only falls. */
const BASELINE: Readonly<Record<string, number>> = {
  "daemon/src/adapters/sqlite-classifier-occupants.ts": 1,
  "daemon/src/adapters/sqlite-seat-startup-facts.ts": 1,
  // pocg.9.53.2 S10b: the two first-start queries moved unchanged from rigspec-instantiator to this guarded reader.
  "daemon/src/adapters/sqlite-seat-reader.ts": 2,
  // pocg.9.47: CoS 2026-12-04 permits the unchanged occupant query moved from the domain; the duplicate probe was removed.
  "daemon/src/adapters/sqlite-seat-occupants.ts": 1,
  "daemon/src/adapters/sqlite-session-name-lookup.ts": 1,
  // qat8 added nodeOfGeneration; pocg.9.18 moved fresh-occupant; pocg.9.21 moved the shadow capture join into the adapter that owns tenures.
  "daemon/src/adapters/sqlite-session-records.ts": 11,
  "daemon/src/adapters/sqlite-telemetry-history-facts.ts": 2,
  "daemon/src/adapters/sqlite-applied-launch-observations.ts": 2,
  "daemon/src/domain/classification-sources.ts": 1,
  "daemon/src/adapters/sqlite-claude-managed-launch.ts": 1,
  "daemon/src/adapters/sqlite-seat-delivery-guard.ts": 1,
};

/** The literals of one source text that name the table. */
function tableLiterals(text: string): number {
  const source = ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true);
  let n = 0;
  const visit = (node: ts.Node): void => {
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) && TABLE.test(node.text)) n++;
    ts.forEachChild(node, visit);
  };
  visit(source);
  return n;
}

function census(): { sites: Record<string, number>; files: number } {
  const sites: Record<string, number> = {};
  let files = 0;
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== "dist" && !(entry.name === "migrations" && dir.endsWith(`${path.sep}db`))) walk(full); }
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
        files++;
        const n = tableLiterals(fs.readFileSync(full, "utf8"));
        if (n > 0) sites[path.relative(PACKAGES, full).split(path.sep).join("/")] = n;
      }
    }
  };
  for (const pkg of fs.readdirSync(PACKAGES)) { const src = path.join(PACKAGES, pkg, "src"); if (fs.existsSync(src)) walk(src); }
  return { sites, files };
}

describe("SQL over occupant_tenures outside the port has no new reader (transitional, until U12d and the topology units)", () => {
  const found = census();

  it("positive control: the census read the source tree, and found the baseline's population", () => {
    expect(found.files, "files scanned").toBeGreaterThan(1000);
    expect(Object.values(found.sites).reduce((a, b) => a + b, 0), "total literals").toBe(Object.values(BASELINE).reduce((a, b) => a + b, 0));
  });

  it("no production file names the table in more SQL strings than the baseline allows (a new reader asks the SessionRecords port)", () => {
    const over = Object.entries(found.sites).filter(([key, n]) => n > (BASELINE[key] ?? 0)).map(([key, n]) => `${key}: ${String(n)} > ${String(BASELINE[key] ?? 0)}`);
    expect(over, "readers above the baseline: ask SessionRecords instead").toEqual([]);
  });

  it("the baseline is tight: a reader that moved lowers its line in the same commit", () => {
    const stale = Object.entries(BASELINE).filter(([key, n]) => (found.sites[key] ?? 0) < n).map(([key, n]) => `${key}: baseline ${String(n)}, found ${String(found.sites[key] ?? 0)}`);
    expect(stale, "lower or delete these lines").toEqual([]);
  });
});

/** The literals naming the table inside one method of one source text. */
function methodLiterals(text: string, method: string): number {
  const source = ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true);
  let body: ts.Node | undefined;
  const find = (node: ts.Node): void => {
    if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === method) body = node;
    else ts.forEachChild(node, find);
  };
  find(source);
  return body === undefined ? -1 : tableLiterals(body.getText(source));
}

describe("workspaces-qat8 raised one row, by exactly nodeOfGeneration's literals (ruling 3)", () => {
  const ADAPTER = "daemon/src/adapters/sqlite-session-records.ts";
  /** The baseline before qat8 (release-7 4868368b4): 25 literals, 8 of them in the adapter. */
  const BEFORE = { total: 25, adapter: 8 };
  const added = methodLiterals(fs.readFileSync(path.join(PACKAGES, ADAPTER), "utf8"), "nodeOfGeneration");
  const moved = methodLiterals(fs.readFileSync(path.join(PACKAGES, ADAPTER), "utf8"), "currentGenerationsOfRig");
  const capture = methodLiterals(fs.readFileSync(path.join(PACKAGES, ADAPTER), "utf8"), "captureBindingOf");

  it("nodeOfGeneration holds one SQL literal (the pre-125 variant is gone)", () => {
    expect(added).toBe(1);
  });
  it("the domain query moved to the adapter without changing the total", () => {
    expect(moved).toBe(1);
    expect(capture).toBe(1);
    expect(BASELINE[ADAPTER]).toBe(BEFORE.adapter + added + moved + capture);
    expect(BASELINE["daemon/src/domain/shadow-capture.ts"]).toBeUndefined();
    expect(BASELINE["daemon/src/domain/fresh-occupant-relation.ts"]).toBeUndefined();
    expect(Object.values(BASELINE).reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(BEFORE.total + added);
  });
});

describe("the instrument counts string literals that name the table, and nothing else", () => {
  it.each([
    ["a string", "db.prepare('SELECT 1 FROM occupant_tenures WHERE node_id = ?');", 1],
    ["a template", "db.prepare(`SELECT g FROM occupant_tenures t WHERE t.node_id = ${id}`);", 1],
    ["two strings", "a('FROM occupant_tenures'); b(\"JOIN occupant_tenures o\");", 2],
  ])("counts %s", (_label, text, expected) => {
    expect(tableLiterals(text)).toBe(expected);
  });

  it.each([
    ["a comment", "// SELECT 1 FROM occupant_tenures"],
    ["a longer name", "db.prepare('SELECT 1 FROM occupant_tenures_archive');"],
    ["an identifier", "const occupant_tenures = 1;"],
  ])("does not count %s", (_label, text) => {
    expect(tableLiterals(text)).toBe(0);
  });
});
