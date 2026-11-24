// workspaces-pocg.9.7 U12c-5b, TRANSITIONAL: claude-code-mode.ts's `conversationCodeMode`, `launchCodeMode` and `recordSessionCodeMode` (which take the raw database through
// CodeModeDb) stay (CoS ruling 2026-11-24 16:36Z, option D) for RestoreOrchestrator and StartupOrchestrator only, until U12c-6 makes `sessionRecords` a required dependency of
// both and deletes the three functions, the interface and this file. Until then the census only falls: no production file may call one of them more often than listed, and a
// file that calls it fewer times must lower its line. A new caller asks the SessionRecords port (sessionCodeModeOf / conversationCodeModeOf / recordCodeMode).
//
// Instrument: the TypeScript AST over every .ts under packages/*/src (declaration files and node_modules/dist skipped), counting call expressions whose callee is one of the
// three names as a bare identifier or as `x.name`. The names are unique in the tree (a text sweep at the base agreed: 4 call sites in 2 files, all in packages/daemon/src).
// Declarations, comments and strings are not calls; claude-code-mode.ts itself (where `launchCodeMode` calls `conversationCodeMode`) is the definition site and is counted
// as one internal call, listed below.
import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const PACKAGES = fileURLToPath(new URL("../..", import.meta.url));
const NAMES = new Set(["conversationCodeMode", "launchCodeMode", "recordSessionCodeMode"]);

/** Production callers of the db-taking copies, `file#function: sites`. Only falls. */
const BASELINE: Readonly<Record<string, number>> = {
  "daemon/src/domain/claude-code-mode.ts#conversationCodeMode": 1,
  "daemon/src/domain/restore-orchestrator.ts#conversationCodeMode": 1,
  "daemon/src/domain/restore-orchestrator.ts#recordSessionCodeMode": 1,
  "daemon/src/domain/startup-orchestrator.ts#launchCodeMode": 1,
  "daemon/src/domain/startup-orchestrator.ts#recordSessionCodeMode": 1,
};

/** `function -> count` of the calls to the three functions in one source text. */
function codeModeCalls(text: string): Record<string, number> {
  const source = ts.createSourceFile("probe.ts", text, ts.ScriptTarget.Latest, true);
  const counts: Record<string, number> = {};
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : null;
      if (name && NAMES.has(name)) counts[name] = (counts[name] ?? 0) + 1;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return counts;
}

function census(): { sites: Record<string, number>; files: number } {
  const sites: Record<string, number> = {};
  let files = 0;
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== "dist") walk(full); }
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) {
        files++;
        for (const [fn, n] of Object.entries(codeModeCalls(fs.readFileSync(full, "utf8")))) sites[`${path.relative(PACKAGES, full).split(path.sep).join("/")}#${fn}`] = n;
      }
    }
  };
  for (const pkg of fs.readdirSync(PACKAGES)) { const src = path.join(PACKAGES, pkg, "src"); if (fs.existsSync(src)) walk(src); }
  return { sites, files };
}

describe("the db-taking Code Mode functions have no new production caller (transitional, until U12c-6)", () => {
  const found = census();

  it("positive control: the census read the source tree, and found the baseline's population", () => {
    expect(found.files, "files scanned").toBeGreaterThan(1000);
    expect(Object.values(found.sites).reduce((a, b) => a + b, 0), "total sites").toBe(Object.values(BASELINE).reduce((a, b) => a + b, 0));
  });

  it("no production file calls one of them more than the baseline allows (a new caller asks the port)", () => {
    const over = Object.entries(found.sites).filter(([key, n]) => n > (BASELINE[key] ?? 0)).map(([key, n]) => `${key}: ${n} > ${BASELINE[key] ?? 0}`);
    expect(over, "callers above the baseline: ask SessionRecords instead").toEqual([]);
  });

  it("the baseline is tight: a caller that moved lowers its line in the same commit", () => {
    const stale = Object.entries(BASELINE).filter(([key, n]) => (found.sites[key] ?? 0) < n).map(([key, n]) => `${key}: baseline ${n}, found ${found.sites[key] ?? 0}`);
    expect(stale, "lower or delete these lines").toEqual([]);
  });
});

describe("the instrument counts calls, and nothing else", () => {
  it.each([
    ["a bare call", "conversationCodeMode(db, 'x');", { conversationCodeMode: 1 }],
    ["a property call", "m.launchCodeMode(db, {});", { launchCodeMode: 1 }],
    ["both, twice", "recordSessionCodeMode(a, 1, true); recordSessionCodeMode(b, 2, false); launchCodeMode(c, {});", { recordSessionCodeMode: 2, launchCodeMode: 1 }],
  ])("counts %s", (_label, text, expected) => {
    expect(codeModeCalls(text)).toEqual(expected);
  });

  it.each([
    ["a declaration", "export function conversationCodeMode(db: unknown) { return false; }"],
    ["an import", "import { launchCodeMode } from './claude-code-mode.js';"],
    ["a comment", "// recordSessionCodeMode(db, id, true)"],
    ["a string", "const s = 'conversationCodeMode(db)';"],
    ["the port's methods", "records.conversationCodeModeOf('x'); records.recordCodeMode('x', true); records.sessionCodeModeOf('x');"],
  ])("does not count %s", (_label, text) => {
    expect(codeModeCalls(text)).toEqual({});
  });
});
