// workspaces-pocg.10.11 & workspaces-pocg.10.19: Tier-3(i) structural reshaping census.
// Enforces:
//   1. Zero `topology-*.ts` files remain at `packages/daemon/src/domain/` root; the moved
//      `topology-converge.ts` and `topology-defaults-installer.ts` live under `domain/topology/`.
//   2. Zero tracked text files reference the moved root topology module paths (AST + text scan).
//   3. `packages/daemon/src/domain/types.ts` exports (or re-exports) none of the 13 extracted
//      RigServices*, EnvReceipt, AttentionNode, ContinuityState, or lifecycle-projection symbols.
import { execFileSync } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 8.8 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(8_800) });

const ROOT = resolve(import.meta.dirname, "../../..");
const DOMAIN = join(ROOT, "packages/daemon/src/domain");
const MOVED = ["topology-converge", "topology-defaults-installer"] as const;
const OLD = new Set(MOVED.map((name) => join(DOMAIN, `${name}.js`)));
const OLD_BASE = new Set(MOVED.map((name) => join(DOMAIN, name)));
const SOURCE_PATH_RE = new RegExp(`(?:^|[^A-Za-z0-9_])(?:src/)?domain/(?:${MOVED.join("|")})(?:\\.(?:ts|js))?(?![A-Za-z0-9_.-])`, "gm");
const RELATIVE_PATH_RE = /\.\.?\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+/g;
const STRING_ESCAPE_RE = /\\[^'"\\bfnrtv]/;
const mentionsMoved = (text: string): boolean => MOVED.some((name) => text.includes(name));

const EXTRACTED_TYPES = [
  "RigServicesWaitTarget",
  "RigServicesSurface",
  "RigServicesCheckpointHook",
  "RigServicesSpec",
  "EnvReceipt",
  "RigServicesRecord",
  "AttentionNode",
  "ContinuityState",
  "NodeRestoreOutcome",
  "NodeOriented",
  "NodeRecoveryGuidance",
  "NodeLifecycleState",
  "RigLifecycleState",
] as const;
const EXTRACTED_SET: Set<string> = new Set(EXTRACTED_TYPES);
const EXTRACTED_MODULES = [
  "rig-services-types",
  "attention-node",
  "continuity-states",
  "lifecycle-state-types",
] as const;

/** Inspect literal module references, including import types, dynamic imports, require, and vi.mock. */
function oldModuleReferences(file: string, text: string): string[] {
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

/** Collect every exported symbol name (direct declarations and re-exports, including `export *`) from a TypeScript file. */
function exportedSymbolsOf(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const exported: string[] = [];
  const hasExportModifier = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) && (ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false);

  for (const stmt of sf.statements) {
    if (
      (ts.isInterfaceDeclaration(stmt)
        || ts.isTypeAliasDeclaration(stmt)
        || ts.isClassDeclaration(stmt)
        || ts.isEnumDeclaration(stmt)
        || ts.isFunctionDeclaration(stmt))
      && stmt.name
      && hasExportModifier(stmt)
    ) {
      exported.push(stmt.name.text);
    } else if (ts.isVariableStatement(stmt) && hasExportModifier(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name)) exported.push(decl.name.text);
      }
    } else if (ts.isExportDeclaration(stmt)) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          exported.push(el.name.text);
          if (el.propertyName) exported.push(el.propertyName.text);
        }
      } else if (!stmt.exportClause && stmt.moduleSpecifier && ts.isStringLiteralLike(stmt.moduleSpecifier)) {
        // Flag any wildcard re-export from the extracted modules too.
        const spec = stmt.moduleSpecifier.text;
        if (EXTRACTED_MODULES.some((mod) => spec.includes(mod))) {
          exported.push(`export*:${spec}`);
        }
      }
    }
  }
  return exported;
}

describe("workspaces-pocg.10.11: topology folder & types.ts extraction census", () => {
  it("positive and negative controls detect old topology paths and types.ts re-exports while accepting new paths", () => {
    const fixture = join(DOMAIN, "fixture.ts");
    const oldConverge = "./topology-" + "converge.js";
    const oldInstaller = "./topology-" + "defaults-installer.js";
    expect(oldModuleReferences(
      fixture,
      `import "${oldConverge}"; export * from "${oldInstaller}"; type T = import("${oldConverge}").TopologyOp; void import("${oldInstaller}"); vi.mock("${oldConverge}");`,
    )).toHaveLength(5);
    expect(oldModuleReferences(
      fixture,
      'import "./topology/topology-converge.js"; import "./topology/topology-defaults-installer.js";',
    )).toEqual([]);

    const scriptFixture = join(ROOT, "scripts", "probe.mjs");
    const oldSrc = "packages/daemon/src/" + "domain/" + "topology-converge.ts";
    expect(oldTextReferences(scriptFixture, `readFileSync("${oldSrc}");`)).not.toEqual([]);
    expect(oldTextReferences(scriptFixture, 'readFileSync("packages/daemon/src/domain/topology/topology-converge.ts");')).toEqual([]);

    expect(
      exportedSymbolsOf(
        "types.ts",
        'export interface AttentionNode { reason: string; }\nexport type { RigServicesSpec } from "./rig-services-types.js";\nexport type { ContinuityState } from "./continuity-states.js";\nexport type { RigLifecycleState } from "./lifecycle-state-types.js";',
      ).filter((s) => EXTRACTED_SET.has(s)),
    ).toEqual(["AttentionNode", "RigServicesSpec", "ContinuityState", "RigLifecycleState"]);
    expect(
      exportedSymbolsOf(
        "types.ts",
        'export * from "./rig-services-types.js";\nexport * from "./continuity-states.js";\nexport * from "./lifecycle-state-types.js";',
      ).filter((s) => s.startsWith("export*:")),
    ).toEqual([
      "export*:./rig-services-types.js",
      "export*:./continuity-states.js",
      "export*:./lifecycle-state-types.js",
    ]);
    expect(
      exportedSymbolsOf(
        "types.ts",
        'import type { RigServicesSpec } from "./rig-services-types.js";\nimport type { NodeLifecycleState } from "./lifecycle-state-types.js";\nexport interface RigSpec { services?: RigServicesSpec; state?: NodeLifecycleState; }',
      ).filter((s) => EXTRACTED_SET.has(s) || s.startsWith("export*:")),
    ).toEqual([]);
  });

  it("zero topology-*.ts at domain root with zero old-path references", () => {
    // 1. Zero topology-*.ts at domain/ root; both moved modules live under domain/topology/.
    const rootTopologyFiles = readdirSync(DOMAIN).filter((name) => name.startsWith("topology-") && name.endsWith(".ts"));
    expect(rootTopologyFiles).toEqual([]);
    for (const name of MOVED) {
      expect(existsSync(join(DOMAIN, `${name}.ts`)), `old root file ${name}.ts must not exist`).toBe(false);
      expect(existsSync(join(DOMAIN, "topology", `${name}.ts`)), `moved file topology/${name}.ts must exist`).toBe(true);
    }

    // 2. Zero tracked files reference the old root module paths.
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
      if (/\.tsx?$/.test(file)) references.push(...oldModuleReferences(absolute, text));
      return references.map((hit) => `${relative(ROOT, absolute)}: ${hit}`);
    });
    console.log(`pocg10.11 topology old-path census: tracked=${String(tracked.length)} text=${String(textFiles)} binary=${String(tracked.length - textFiles)}`);
    expect(textFiles).toBeGreaterThan(1000);
    expect(offenders).toEqual([]);
  });

  it("types.ts exports none of the 13 extracted RigServices, EnvReceipt, AttentionNode, ContinuityState, or lifecycle-projection symbols", () => {
    // 3. AST export census of domain/types.ts exports none of the 13 extracted symbols (no re-export shims).
    const typesFile = join(DOMAIN, "types.ts");
    const typesExports = exportedSymbolsOf(typesFile, readFileSync(typesFile, "utf8"));
    expect(typesExports.length).toBeGreaterThan(20); // anti-vacuity
    const forbidden = typesExports.filter((sym) => EXTRACTED_SET.has(sym) || sym.startsWith("export*:"));
    expect(forbidden).toEqual([]);
  });
});
