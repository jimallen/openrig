// workspaces-43k2.99 (F201, HEX-002): no domain module reads ps output. The process table hands the domain a start instant
// (epoch ms); the ps adapters read the ps -o lstart= text. The one date-shaped pattern the domain keeps is the stamp codec's
// (domain/process-start-stamp.ts): it reads the domain's OWN stored identity format, whose layout dates from the days the
// domain stored ps text and stays byte-identical, so stored identities need no migration.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));

function tsFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? tsFiles(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []);
}

/** The lstart date shape (weekday, month, day, time, year) as a regex literal writes it: \w{3}\s+\w{3} or [A-Z][a-z]{2}\s+[A-Z][a-z]{2}. */
const LSTART_SHAPED_REGEX = /\\w\{3\}\\s[+*]\(?\\w\{3\}|\[A-Z\]\[a-z\]\{2\}\\s[+*]\(?\[A-Z\]\[a-z\]\{2\}/;

/** An identifier naming lstart: lstart..., ...Lstart..., ..._LSTART_... . Case matters: causalStart, toolStartedAt and idleSpellStart are not lstart. */
const LSTART_NAME = /^lstart|_lstart|Lstart|LSTART/;

interface Sites { lstartNames: string[]; lstartShapedRegexes: string[] }

/** Code only (the AST, so comments and prose never count): identifiers that name lstart, and regex literals of its date shape. */
function lstartSites(source: string, name = "x.ts"): Sites {
  const sf = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
  const out: Sites = { lstartNames: [], lstartShapedRegexes: [] };
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && LSTART_NAME.test(node.text)) out.lstartNames.push(node.text);
    if (node.kind === ts.SyntaxKind.RegularExpressionLiteral && LSTART_SHAPED_REGEX.test(node.getText(sf))) out.lstartShapedRegexes.push(node.getText(sf));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function census(dir: string): Map<string, Sites> {
  const found: Map<string, Sites> = new Map();
  for (const file of tsFiles(dir)) {
    const sites = lstartSites(readFileSync(file, "utf8"), file);
    if (sites.lstartNames.length > 0 || sites.lstartShapedRegexes.length > 0) found.set(file.slice(SRC.length), sites);
  }
  return found;
}

describe("workspaces-43k2.99: the domain never reads ps lstart text", () => {
  it("no domain module names lstart in code, and the only date-shaped pattern in the domain is the stamp codec's", () => {
    const domain = census(join(SRC, "domain"));
    const named = [...domain].filter(([, s]) => s.lstartNames.length > 0).map(([f, s]) => f + ": " + [...new Set(s.lstartNames)].join(", "));
    expect(named).toEqual([]);
    const shaped = [...domain].filter(([, s]) => s.lstartShapedRegexes.length > 0).map(([f, s]) => [f, s.lstartShapedRegexes.length]);
    // Positive control on the domain tree: the stamp codec's one pattern is found, so a clean result elsewhere is a real absence.
    expect(shaped).toEqual([["domain/process-start-stamp.ts", 1]]);
    expect(tsFiles(join(SRC, "domain")).length).toBeGreaterThan(300);
  });

  it("the ps adapters own lstart: the reader is adapters/ps-lstart.ts, and the parsers live in adapters", () => {
    const adapters = census(join(SRC, "adapters"));
    expect(adapters.get("adapters/ps-lstart.ts")?.lstartNames).toContain("parsePsLstart");
    expect([...adapters.keys()]).toEqual(expect.arrayContaining(["adapters/ps-lstart.ts", "adapters/node-process-table.ts", "adapters/node-verified-process-signaler.ts"]));
  });

  it("the scanner: flags an lstart name and both regex spellings, never a comment or a string", () => {
    expect(lstartSites("export function parsePsLstartMs(s: string) { return s; }").lstartNames).toEqual(["parsePsLstartMs"]);
    expect(lstartSites("const causalStart = 1, toolStartedAt = 2, idleSpellStart = 3, terminalStartup = 4;").lstartNames).toEqual([]);
    expect(lstartSites("const lstart = 1, SINGLE_PID_LSTART_FRAGMENT_RE = 2; lstartToMinTs(lstart);").lstartNames).toEqual(["lstart", "SINGLE_PID_LSTART_FRAGMENT_RE", "lstartToMinTs", "lstart"]);
    expect(lstartSites(String.raw`const r = /^\w{3}\s+(\w{3})\s+(\d+)$/;`).lstartShapedRegexes).toHaveLength(1);
    expect(lstartSites(String.raw`const r = /\b[A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+/;`).lstartShapedRegexes).toHaveLength(1);
    expect(lstartSites(String.raw`// parsePsLstartMs(/\w{3}\s+\w{3}/)` + "\nconst hint = \"ps -o lstart= -p 1\";")).toEqual({ lstartNames: [], lstartShapedRegexes: [] });
    expect(lstartSites(String.raw`const r = /^\d{4}-\d{2}-\d{2}T/;`).lstartShapedRegexes).toEqual([]);
  });
});
