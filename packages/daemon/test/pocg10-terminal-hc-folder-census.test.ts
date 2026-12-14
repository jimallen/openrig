// workspaces-pocg.10.15 + workspaces-pocg.10.24: all 10 pure hc-* terminal/protocol/health modules have one home under domain/terminal/ with zero root hc-*.ts files or shims.
import { execFileSync } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 9.4 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(9_400) });

const ROOT = resolve(import.meta.dirname, "../../..");
const DOMAIN = join(ROOT, "packages/daemon/src/domain");
const MOVED = [
  "hc-core-refusal-health",
  "hc-delivery-outcome",
  "hc-delivery-token",
  "hc-launch-blocked-health",
  "hc-protocol",
  "hc-terminal-name",
  "hc-unsettled-health",
  "hc-unsettled-sweep",
  "hc-untested-version-health",
  "hc-version",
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

/** Find source-path text and relative module specifiers in any tracked text format (never flags adapters/hc-* facades). */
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

describe("workspaces-pocg.10.15: terminal hc-* folder census", () => {
  it("positive and negative controls detect old domain hc-* paths while accepting domain/terminal/ and adapters/hc-* facades", () => {
    const fixture = join(DOMAIN, "fixture.ts");
    const oldProto = "./hc-" + "protocol.js";
    const oldVer = "./hc-" + "version.js";
    const oldTok = "./hc-" + "delivery-token.js";
    expect(
      oldReferences(
        fixture,
        `import "${oldProto}"; export * from "${oldVer}"; type T = import("${oldTok}").DeliveryToken; void import("${oldProto}"); vi.mock("${oldVer}");`,
      ),
    ).toHaveLength(5);
    expect(
      oldReferences(
        fixture,
        'import "./terminal/hc-protocol.js"; import "./terminal/hc-version.js"; import "../adapters/hc-version.js"; import "../adapters/hc-delivery-token.js";',
      ),
    ).toEqual([]);

    const scriptFixture = join(ROOT, "scripts", "probe.mjs");
    const oldSrc = "packages/daemon/src/" + "domain/" + "hc-protocol.ts";
    expect(oldTextReferences(scriptFixture, `readFileSync("${oldSrc}");`)).not.toEqual([]);
    expect(
      oldTextReferences(
        scriptFixture,
        'readFileSync("packages/daemon/src/domain/terminal/hc-protocol.ts"); import "../packages/daemon/src/adapters/hc-version.js"; import "../packages/daemon/src/adapters/hc-delivery-token.js";',
      ),
    ).toEqual([]);
  });

  it("moves all 10 hc-* modules into domain/terminal/ with zero root hc-*.ts files, shims, or old-path references", () => {
    expect(MOVED).toHaveLength(10);
    expect(readdirSync(DOMAIN).filter((name) => /^hc-.*\.ts$/.test(name))).toEqual([]);
    for (const name of MOVED) {
      expect(existsSync(join(DOMAIN, `${name}.ts`)), `root file ${name}.ts must not exist`).toBe(false);
      const target = join(DOMAIN, "terminal", `${name}.ts`);
      expect(existsSync(target), `moved file terminal/${name}.ts must exist`).toBe(true);
      const ownLines = readFileSync(target, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("//") && !line.startsWith("*") && !line.startsWith("/*"))
        .filter((line) => !/^(export\s+(\*|\{[^}]*\})\s+from\s|import\s)/.test(line));
      expect(ownLines.length, `non-stub implementation: ${name}`).toBeGreaterThanOrEqual(3);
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
    console.log(`pocg10.15 terminal hc old-path census: tracked=${String(tracked.length)} scanned=${String(tracked.length)} text=${String(textFiles)} binary=${String(tracked.length - textFiles)}`);
    expect(textFiles).toBeGreaterThan(1000);
    expect(offenders).toEqual([]);
  });
});
