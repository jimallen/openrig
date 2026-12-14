// workspaces-u1dw.1 N2: the CLI's default daemon host has one spelling, DEFAULT_HOST in daemon-lifecycle.ts. A fallback written as
// `x ?? "127.0.0.1"` is a second copy of that default: change DEFAULT_HOST and that site keeps the old value (the F003 defect, where a
// host-less launchd job compared against a different default). This census parses every packages/cli/src file and finds, positionally,
// each `??` whose right operand is the string literal "127.0.0.1". One site is allowed: client.ts, which daemon-lifecycle.ts imports,
// so client.ts cannot import DEFAULT_HOST back without an import cycle. What it does not see: the literal outside a `??` (loopback
// membership sets such as ["127.0.0.1", "localhost", "[::1]"], which name loopback rather than the default, and object fields such as
// home-daemon-address.ts's BUILT_IN, also below daemon-lifecycle.ts in the import graph).
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { DEFAULT_HOST } from "../src/daemon-lifecycle.js";

const REPO = resolve(import.meta.dirname, "../../..");
const LITERAL = "127.0.0.1";
/** The one site allowed to spell the default itself, with the reason it cannot import DEFAULT_HOST. */
const ALLOWED: ReadonlyMap<string, string> = new Map([["packages/cli/src/client.ts", "imported by daemon-lifecycle.ts: importing DEFAULT_HOST back is a cycle"]]);

/** Every `left ?? "127.0.0.1"` in the source, as file:line. */
export function defaultHostFallbacksIn(file: string, source: string): string[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
      const right = ts.isParenthesizedExpression(n.right) ? n.right.expression : n.right;
      if (ts.isStringLiteralLike(right) && right.text === LITERAL) hits.push(`${file}:${String(sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1)}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return hits;
}

function cliSourceFiles(): string[] {
  const r = spawnSync("git", ["-C", REPO, "ls-files", "-z", "--", ":(glob)packages/cli/src/**/*.ts"], { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`git ls-files failed: ${r.stderr}`);
  return r.stdout.split("\0").filter(Boolean);
}

describe("the CLI spells its default daemon host once (workspaces-u1dw.1 N2)", () => {
  it("the finder sees a fallback in each form it must, and nothing else (positive and negative controls)", () => {
    const fixture = [
      'const a = x ?? "127.0.0.1";',
      'const b = (y ?? "127.0.0.1");',
      "const c = z ?? ('127.0.0.1');",
      'const d = w ?? DEFAULT_HOST;',
      'const e = ["127.0.0.1", "localhost"].includes(h);',
      'const f = { host: "127.0.0.1" };',
      'const g = v || "127.0.0.1";',
    ].join("\n");
    expect(defaultHostFallbacksIn("fixture.ts", fixture)).toEqual(["fixture.ts:1", "fixture.ts:2", "fixture.ts:3"]);
  });

  it("DEFAULT_HOST is the literal the census looks for", () => {
    expect(DEFAULT_HOST).toBe(LITERAL);
  });

  it("no packages/cli/src file other than the allowed one writes `?? \"127.0.0.1\"`", () => {
    const files = cliSourceFiles();
    // Population control: a wrong pathspec would scan nothing and pass.
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain("packages/cli/src/daemon-lifecycle.ts");
    const hits = files.flatMap((f) => defaultHostFallbacksIn(f, readFileSync(join(REPO, f), "utf-8")));
    const outside = hits.filter((h) => !ALLOWED.has(h.slice(0, h.lastIndexOf(":"))));
    expect(outside, `use DEFAULT_HOST from daemon-lifecycle.ts at: ${outside.join(", ")}`).toEqual([]);
    // The allowance stays exact: an allowed file that no longer spells the literal is removed from ALLOWED.
    for (const file of ALLOWED.keys()) expect(hits.some((h) => h.startsWith(`${file}:`)), `${file} no longer needs its allowance`).toBe(true);
  });
});
