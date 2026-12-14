// workspaces-pocg.10.27: clean queue domain modules have one home under domain/queue/ with no root shims.
import { execFileSync } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 7.9 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(7_900) });

const ROOT = resolve(import.meta.dirname, "../../..");
const DOMAIN = join(ROOT, "packages/daemon/src/domain");
const MOVED = [
  "queue-handoff-successor",
  "queue-nudge-text",
  "queue-pickup",
  "queue-recovery",
  "queue-retention",
  "queue-states",
  "queue-stuck-sweep",
  "queue-target-repo",
  "queue-wait-backoff",
  "queue-waiting",
  "queue-wake-repository",
] as const;
const OLD = new Set(MOVED.map((name) => join(DOMAIN, `${name}.js`)));
const OLD_BASE = new Set(MOVED.map((name) => join(DOMAIN, name)));
const SOURCE_PATH_RE = new RegExp(`(?:^|[^A-Za-z0-9_])(?:src/)?domain/(?:${MOVED.join("|")})(?:\\.(?:ts|js))?(?![A-Za-z0-9_.-])`, "gm");
const RELATIVE_PATH_RE = /\.\.?\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+/g;
const STRING_ESCAPE_RE = /\\[^'"\\bfnrtv]/;
const mentionsMoved = (text: string): boolean => MOVED.some((name) => text.includes(name));

/** Inspect literal module references, including import types, dynamic imports, require, and vi.mock. */
function oldReferences(file: string, text: string): string[] {
  if (!mentionsMoved(text) && !STRING_ESCAPE_RE.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  const hits: string[] = [];
  function record(node: ts.Node): void {
    if (ts.isStringLiteralLike(node) && node.text.startsWith(".") && OLD.has(resolve(dirname(file), node.text))) {
      hits.push(node.text);
    }
  }
  function visit(node: ts.Node): void {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) record(node.moduleSpecifier);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) record(node.argument.literal);
    if (
      ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || node.expression.getText(source) === "vi.mock"
        || node.expression.getText(source) === "require")
      && node.arguments[0]
    ) {
      record(node.arguments[0]);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return hits;
}

/** Find source-path text and relative module specifiers in any tracked text format. */
function oldTextReferences(file: string, text: string): string[] {
  if (!mentionsMoved(text)) return [];
  const hits = [...text.matchAll(SOURCE_PATH_RE)].map((match) => match[0].trim());
  for (const match of text.matchAll(RELATIVE_PATH_RE)) {
    const target = resolve(dirname(file), match[0]);
    const base = target.replace(/\.(?:ts|js)$/, "");
    if (OLD_BASE.has(base)) hits.push(match[0]);
  }
  return hits;
}

describe("workspaces-pocg.10.27: queue folder census", () => {
  it("positive and negative controls detect old queue paths while accepting domain/queue/ paths", () => {
    const fixture = join(DOMAIN, "fixture.ts");
    const oldStates = "./queue-" + "states.js";
    const oldPickup = "./queue-" + "pickup.js";
    const oldSweep = "./queue-" + "stuck-sweep.js";
    expect(
      oldReferences(
        fixture,
        `import "${oldStates}"; export * from "${oldPickup}"; type T = import("${oldSweep}").StuckSweepResult; void import("${oldStates}"); vi.mock("${oldPickup}");`,
      ),
    ).toHaveLength(5);
    expect(
      oldReferences(
        fixture,
        'import "./queue/queue-states.js"; import "./queue/queue-pickup.js"; import "./queue/queue-stuck-sweep.js";',
      ),
    ).toEqual([]);

    const scriptFixture = join(ROOT, "scripts", "probe.mjs");
    const oldSrc = "packages/daemon/src/" + "domain/" + "queue-states.ts";
    const oldPickupSrc = "packages/daemon/src/" + "domain/" + "queue-pickup.ts";
    expect(oldTextReferences(scriptFixture, `readFileSync("${oldSrc}"); readFileSync("${oldPickupSrc}");`)).toHaveLength(2);
    expect(oldTextReferences(scriptFixture, 'readFileSync("packages/daemon/src/domain/queue/queue-states.ts"); readFileSync("packages/daemon/src/domain/queue/queue-pickup.ts");')).toEqual([]);
  });

  it("moves the 11 queue domain modules into domain/queue/ with zero root shims or old-path references", () => {
    expect(MOVED).toHaveLength(11);
    for (const name of MOVED) {
      expect(existsSync(join(DOMAIN, `${name}.ts`)), `root file ${name}.ts must not exist`).toBe(false);
      expect(existsSync(join(DOMAIN, "queue", `${name}.ts`)), `moved file queue/${name}.ts must exist`).toBe(true);
    }

    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
    expect(tracked.length).toBeGreaterThan(1000);
    let textFiles = 0;
    const offenders = tracked.flatMap((file) => {
      const absolute = join(ROOT, file);
      if (!existsSync(absolute)) return [];
      const bytes = readFileSync(absolute);
      if (bytes.includes(0) || !isUtf8(bytes)) return [];
      textFiles++;
      const text = bytes.toString("utf8");
      const references = oldTextReferences(absolute, text);
      if (/\.tsx?$/.test(file)) references.push(...oldReferences(absolute, text));
      return references.map((hit) => `${relative(ROOT, absolute)}: ${hit}`);
    });
    console.log(`pocg10.27 queue old-path census: tracked=${String(tracked.length)} scanned=${String(tracked.length)} text=${String(textFiles)} binary=${String(tracked.length - textFiles)}`);
    expect(textFiles).toBeGreaterThan(1000);
    expect(offenders).toEqual([]);
  });
});
