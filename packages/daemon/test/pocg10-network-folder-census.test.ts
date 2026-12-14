// workspaces-pocg.10.17 + workspaces-pocg.10.33: all 6 daemon network/address/bind-plan modules live under
// domain/network/ with zero root bind-*.ts files, shims, or old-path references.
// Threat line: Flat root bind-*.ts shims or stale domain/bind-* imports split daemon bind-provenance policy across
// two directories and let network-boundary audits miss the moved module.
import { execFileSync } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 11.5 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(11_500) });

const ROOT = resolve(import.meta.dirname, "../../..");
const DOMAIN = join(ROOT, "packages/daemon/src/domain");
const NETWORK = ["bind-plan", "daemon-endpoint", "daemon-url", "loopback-address", "tailnet-address", "remote-write-policy"] as const;
const OLD = new Set(NETWORK.map((name) => join(DOMAIN, `${name}.js`)));
const OLD_BASE = new Set(NETWORK.map((name) => join(DOMAIN, name)));
const SOURCE_PATH_RE = new RegExp(`(?:^|[^A-Za-z0-9_])(?:src/)?domain/(?:${NETWORK.join("|")})(?:\\.(?:ts|js))?(?![A-Za-z0-9_.-])`, "gm");
const RELATIVE_PATH_RE = /\.\.?\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+/g;
const STRING_ESCAPE_RE = /\\[^'"\\bfnrtv]/;
const mentionsMoved = (text: string): boolean => NETWORK.some((name) => text.includes(name));

/** Inspect literal module references, including import types, dynamic imports and vi.mock. */
function oldReferences(file: string, text: string): string[] {
  if (!mentionsMoved(text) && !STRING_ESCAPE_RE.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  const hits: string[] = [];
  function record(node: ts.Node): void {
    if (ts.isStringLiteralLike(node) && node.text.startsWith(".") && OLD.has(resolve(dirname(file), node.text))) hits.push(node.text);
  }
  function visit(node: ts.Node): void {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) record(node.moduleSpecifier);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) record(node.argument.literal);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === "vi.mock" || node.expression.getText(source) === "require") && node.arguments[0]) record(node.arguments[0]);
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
    const path = resolve(dirname(file), match[0]);
    const base = path.replace(/\.(?:ts|js)$/, "");
    if (OLD_BASE.has(base)) hits.push(match[0]);
  }
  return hits;
}

describe("domain/network/ bounded context folder census (threat: flat root bind-*.ts shims or stale domain/bind-* imports split daemon bind-provenance policy across two directories and let network-boundary audits miss the moved module)", () => {
  it("moves all 6 daemon network/address/bind-plan modules into domain/network/ with zero root bind-*.ts files, shims, or old-path references", () => {
    expect(NETWORK).toHaveLength(6);
    for (const name of NETWORK) {
      expect(existsSync(join(DOMAIN, `${name}.ts`)), name).toBe(false);
      expect(existsSync(join(DOMAIN, "network", `${name}.ts`)), name).toBe(true);
    }
    expect(readdirSync(DOMAIN).filter((entry) => /^bind-.*\.ts$/.test(entry))).toEqual([]);
  });

  it("has no tracked AST or text reference to an old domain/network-* root path", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
    expect(tracked.length).toBeGreaterThan(1000);
    let textFiles = 0;
    const offenders = tracked.flatMap((file) => {
      const bytes = readFileSync(join(ROOT, file));
      if (bytes.includes(0) || !isUtf8(bytes)) return [];
      textFiles++;
      const text = bytes.toString("utf8");
      const absolute = join(ROOT, file);
      const references = oldTextReferences(absolute, text);
      if (/\.tsx?$/.test(file)) references.push(...oldReferences(absolute, text));
      return references.map((path) => `${relative(ROOT, absolute)}: ${path}`);
    });
    console.log(`network old-path census: tracked=${String(tracked.length)} scanned=${String(tracked.length)} text=${String(textFiles)} binary=${String(tracked.length - textFiles)}`);
    expect(textFiles).toBeGreaterThan(1000);
    expect(offenders).toEqual([]);
  });

  it("detects planted old-path module references and accepts domain/network/, adapter, and surface paths", () => {
    const fixture = join(DOMAIN, "fixture.ts");
    expect(
      oldReferences(
        fixture,
        'import "./bind-plan.js"; import "./daemon-endpoint.js"; export * from "./daemon-url.js"; type T = import("./loopback-address.js").T; void import("./tailnet-address.js"); vi.mock("./remote-write-policy.js");',
      ),
    ).toHaveLength(6);
    expect(
      oldReferences(
        fixture,
        'import "./network/bind-plan.js"; import "./network/daemon-endpoint.js"; import "../adapters/daemon-url.js"; import "../daemon-endpoint-surface.js";',
      ),
    ).toEqual([]);
    const escaped = 'import "./loopback' + String.fromCharCode(92) + 'u002daddress.js";';
    expect(oldReferences(fixture, escaped)).toEqual(["./loopback-address.js"]);
  });

  it("detects non-TypeScript imports and source paths, and accepts domain/network/, adapters/daemon-url, and package.json exports", () => {
    const fixture = join(ROOT, "scripts", "probe.mjs");
    const oldImport = "../packages/daemon/src/" + "domain/" + "daemon-endpoint.js";
    const oldSource = "packages/daemon/src/" + "domain/" + "remote-write-policy.ts";
    const oldBindPlan = "packages/daemon/src/" + "domain/" + "bind-plan.ts";
    expect(oldTextReferences(fixture, `import "${oldImport}";`)).not.toEqual([]);
    expect(oldTextReferences(fixture, `readFileSync("${oldSource}");`)).not.toEqual([]);
    expect(oldTextReferences(fixture, `readFileSync("${oldBindPlan}");`)).not.toEqual([]);
    expect(oldTextReferences(fixture, `import "${oldImport.slice(0, -3)}";`)).not.toEqual([]);
    expect(oldTextReferences(fixture, 'import "../packages/daemon/src/domain/network/bind-plan.js";')).toEqual([]);
    expect(oldTextReferences(fixture, 'import "../packages/daemon/src/domain/network/daemon-endpoint.js";')).toEqual([]);
    expect(oldTextReferences(fixture, 'import "../packages/daemon/src/adapters/daemon-url.js";')).toEqual([]);
    expect(oldTextReferences(fixture, 'readFileSync("packages/daemon/src/daemon-endpoint-surface.ts");')).toEqual([]);
    expect(oldTextReferences(join(ROOT, "packages/daemon/package.json"), '"./daemon-endpoint": {}, "./loopback-address": {}')).toEqual([]);
  });
});
