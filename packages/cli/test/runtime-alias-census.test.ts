// workspaces-pocg.12: the CLI keeps no runtime or vendor vocabulary of its own. The daemon owns it (domain/runtime.ts, workspaces-pocg.5) and the CLI reads it through the published surface
// @openrig/daemon/runtime. The CLI used to re-type it as a union ("claude" | "codex", "claude-code" | "codex") and as arrays (["claude", "codex"] as const), so a runtime added to the daemon
// would have been rejected or mislabelled by the CLI. This census parses every packages/cli/src file and finds, positionally, each union type and each array literal whose members are ALL
// runtime or vendor spellings. What it does not see (direct literals only, the residual pocg.5 stated): a lone spelling with null/undefined, a computed string, one comparison `x === "codex"`, a record keyed by the names.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";

const REPO = resolve(import.meta.dirname, "../../..");
/** Runtime and vendor spellings, including retired PDA so mixed sets cannot evade the census. */
const SPELLINGS: ReadonlySet<string> = new Set(["claude-code", "codex", "claude", "pi", "omp", "pda", "stub", "terminal"]);

interface Hit { file: string; line: number; form: "union" | "array"; text: string }

/** Every union of >= 2 string-literal types, and every array of >= 2 string literals, whose members are all runtime or vendor spellings. */
export function runtimeSetsIn(file: string, source: string): Hit[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const hits: Hit[] = [];
  const lineOf = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const visit = (n: ts.Node): void => {
    if (ts.isUnionTypeNode(n)) {
      // null and undefined are how an optional runtime field is typed: strip them before the all-spellings test, so `"claude" | undefined | "codex"` is found.
      const members = n.types.filter((t) => t.kind !== ts.SyntaxKind.UndefinedKeyword && !(ts.isLiteralTypeNode(t) && t.literal.kind === ts.SyntaxKind.NullKeyword));
      const names = members.map((t) => (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal) ? t.literal.text : null));
      if (names.length >= 2 && names.every((v): v is string => v !== null && SPELLINGS.has(v))) hits.push({ file, line: lineOf(n), form: "union", text: n.getText(sf).replace(/\s+/g, " ").slice(0, 80) });
    }
    if (ts.isArrayLiteralExpression(n)) {
      const names = n.elements.map((e) => (ts.isStringLiteralLike(e) ? e.text : null));
      if (names.length >= 2 && names.every((v): v is string => v !== null && SPELLINGS.has(v))) hits.push({ file, line: lineOf(n), form: "array", text: n.getText(sf).replace(/\s+/g, " ").slice(0, 80) });
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits;
}

/** The sets the CLI may keep, each with its reason. Nothing else. */
const ALLOWED: ReadonlyArray<{ file: string; text: string; why: string }> = [
  { file: "packages/cli/src/commands/context.ts", text: '["claude-code", "claude", "codex"]', why: "the --runtime flag's accepted spellings: BOTH spellings of Claude are the flag's own contract" },
  { file: "packages/cli/src/commands/provider.ts", text: '["codex", "claude"]', why: "the order the usage refresh asks the providers in (codex first), the request's own contract; two sites" },
];

function population(): Array<{ file: string; source: string }> {
  const files = spawnSync("git", ["-C", REPO, "ls-files", "packages/cli/src"], { encoding: "utf8" }).stdout.split("\n").filter((f) => /\.(ts|tsx|mts|cts)$/.test(f));
  return files.map((file) => ({ file, source: readFileSync(join(REPO, file), "utf8") }));
}

describe("census: the CLI re-types no runtime or vendor set (workspaces-pocg.12)", () => {
  it("the instrument: a union and an array of runtime spellings are found in every shape; a set with another member, or a lone spelling, is not", () => {
    const found = (src: string) => runtimeSetsIn("x.ts", src).map((h) => `${h.form}:${h.text}`);
    expect(found('type A = "claude" | "codex";')).toEqual(['union:"claude" | "codex"']);
    expect(found('type B = "claude-code" | "codex" | "pi";')).toEqual(['union:"claude-code" | "codex" | "pi"']);
    expect(found('type Retired = "pi" | "pda"; const retired = ["pi", "pda"];')).toEqual(['union:"pi" | "pda"', 'array:["pi", "pda"]']);
    expect(found('const C = ["claude", "codex"] as const;')).toEqual(['array:["claude", "codex"]']);
    expect(found("const D = ['codex', 'claude-code'];")).toEqual(["array:['codex', 'claude-code']"]);
    expect(found("function f(r: \"claude\" | \"codex\") {}")).toEqual(['union:"claude" | "codex"']);
    expect(found('type E = "terminal" | "gateway"; const F = ["codex", "external"]; type G = "codex"; const H = ["claude"];')).toEqual([]);
    expect(found('type I = "claude" | undefined | "codex";')).toEqual(['union:"claude" | undefined | "codex"']);
    expect(found('type J = "claude-code" | null | "codex"; type K = "codex" | undefined; type L = "claude" | undefined | "gateway";')).toEqual(['union:"claude-code" | null | "codex"']);
  });

  it("the population: the CLI source is scanned (positive control), and every set it finds is one it is allowed to keep, exactly", () => {
    const sources = population();
    expect(sources.length).toBeGreaterThan(100);
    expect(sources.some((s) => s.file === "packages/cli/src/commands/plugin.ts")).toBe(true);
    const hits = sources.flatMap((s) => runtimeSetsIn(s.file, s.source));
    const unlisted = hits.filter((h) => !ALLOWED.some((a) => a.file === h.file && a.text === h.text));
    expect(unlisted.map((h) => `${h.file}:${h.line} ${h.text}`)).toEqual([]);
    for (const a of ALLOWED) expect(hits.some((h) => h.file === a.file && h.text === a.text), `${a.file} ${a.text} (${a.why})`).toBe(true);
    expect(hits).toHaveLength(3);
  });
});
