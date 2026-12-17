import { readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { REV_PARSE_GIT_DIRECTORIES, REV_PARSE_HEAD, REV_PARSE_SHOW_TOPLEVEL } from "../src/adapters/git-rev-parse.js";
import { must } from "./helpers/must.js";

/**
 * workspaces-xv0z: the three `git rev-parse` questions both node git adapters ask (the workspace adapter and the catalog adapter) are defined once, in src/adapters/git-rev-parse.ts. A census over
 * every file under src/ (a TypeScript parse of each array literal, never a grep of prose): each vector appears as a literal in exactly one place, the util; both adapters use all three; no
 * domain file imports the util. The adapters' own tests (node-workspace-repository.test.ts and the catalog git-reads tests) are what kill a change to a vector's content.
 */
const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? walk(nodePath.join(dir, entry.name)) : entry.isFile() && entry.name.endsWith(".ts") ? [nodePath.join(dir, entry.name)] : []);
const files = walk(SRC).map((abs) => ({ rel: nodePath.relative(SRC, abs), source: ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true) }));

/** The array literals whose string elements contain `vector` as a contiguous run (so `["-C", dir, "rev-parse", "HEAD"]` counts, `["rev-parse", "--short", "HEAD"]` does not). */
function literalsHolding(vector: readonly string[]): string[] {
  const found: string[] = [];
  for (const { rel, source } of files) {
    const visit = (node: ts.Node): void => {
      if (ts.isArrayLiteralExpression(node)) {
        const texts = node.elements.map((el) => (ts.isStringLiteral(el) || ts.isNoSubstitutionTemplateLiteral(el) ? el.text : null));
        for (let i = 0; i + vector.length <= texts.length; i++) {
          if (vector.every((part, k) => texts[i + k] === part)) { found.push(`${rel}:${String(source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1)}`); break; }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

const VECTORS: [name: string, value: readonly string[]][] = [
  ["REV_PARSE_SHOW_TOPLEVEL", REV_PARSE_SHOW_TOPLEVEL],
  ["REV_PARSE_HEAD", REV_PARSE_HEAD],
  ["REV_PARSE_GIT_DIRECTORIES", REV_PARSE_GIT_DIRECTORIES],
];

describe("the three duplicated git rev-parse vectors are defined once", () => {
  it.each(VECTORS)("%s is a literal in the util and nowhere else in src", (_name, value) => {
    expect(files.length, "positive control: the census parsed the daemon's source").toBeGreaterThan(500);
    const holders = literalsHolding(value);
    expect(holders.map((h) => h.split(":")[0]), `holders of ${value.join(" ")}`).toEqual(["adapters/git-rev-parse.ts"]);
  });

  it("the vectors are the exact commands the adapters ran before (byte-identical behaviour)", () => {
    expect([...REV_PARSE_SHOW_TOPLEVEL]).toEqual(["rev-parse", "--show-toplevel"]);
    expect([...REV_PARSE_HEAD]).toEqual(["rev-parse", "HEAD"]);
    expect([...REV_PARSE_GIT_DIRECTORIES]).toEqual(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]);
  });

  it.each(["adapters/node-workspace-repository.ts", "adapters/skill-catalog-git-reads.ts"])("%s uses all three constants", (rel) => {
    const { source } = must(files.find((f) => f.rel === rel));
    const used: Set<string> = new Set();
    const visit = (n: ts.Node): void => { if (ts.isIdentifier(n) && n.text.startsWith("REV_PARSE_")) used.add(n.text); ts.forEachChild(n, visit); };
    // the import statement names them too; count only uses outside imports
    for (const st of source.statements) if (!ts.isImportDeclaration(st)) visit(st);
    expect([...used].sort()).toEqual(["REV_PARSE_GIT_DIRECTORIES", "REV_PARSE_HEAD", "REV_PARSE_SHOW_TOPLEVEL"]);
  });

  it("no domain file imports the util (it stays on the adapter side)", () => {
    const importers = files.filter(({ rel, source }) => rel.startsWith("domain/") && source.getFullText().includes("git-rev-parse")).map((f) => f.rel);
    expect(importers).toEqual([]);
  });
});
