// pocg.22 census: domain/types.ts holds only what several files share. Parsed (TypeScript AST), not grepped.
//   Rule 1: every export of types.ts is imported by at least one file (src or test); an export nobody imports is not an export.
//   Rule 2: an export imported by exactly ONE src file lives in that file, together with the types.ts declarations that only it
//           supports. It stays only while a declaration that is NOT itself bound for that same file uses it (moving it would make
//           types.ts import the consumer, which points the dependency the wrong way). Computed as a greatest fixpoint, so a group
//           that moves together (NodeDetailEntry and its parts) is flagged whole.
// An import counts in all four forms: `import { X }`, `import type { X }`, `import("./types.js").X`, and `export { X } from`.
// A namespace import (`import * as T from ".../types.js"`) cannot be attributed to a name, so it is a failure here, not a skip.
// Found at the base of pocg.22 (release-7 d4a9bb0fa): see the hand-back for the counted rows.
import fs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { must } from "./helpers/must.js";

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const TEST = fileURLToPath(new URL("./", import.meta.url));
const TYPES = nodePath.join(SRC, "domain", "types.ts");

interface SourceText { path: string; text: string }
interface Census {
  exports: string[];
  /** export name -> files (absolute) that import it */
  importers: Map<string, Set<string>>;
  /** export name -> the other top-level declarations of types.ts that mention it */
  referencers: Map<string, Set<string>>;
  namespaceImports: string[];
  /** `export ... from` and `export *` statements in types.ts itself: a re-export is a shim whatever it names */
  reexports: string[];
}

function parse(path: string, text: string): ts.SourceFile {
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
}

/** Every name a top-level statement declares: all declarators of a variable statement, not only the first. */
function declNames(st: ts.Statement): string[] {
  if (ts.isVariableStatement(st)) return st.declarationList.declarations.flatMap((d) => ts.isIdentifier(d.name) ? [d.name.text] : []);
  const named = st as ts.Statement & { name?: ts.Node };
  return named.name && ts.isIdentifier(named.name) ? [named.name.text] : [];
}

function isExported(st: ts.Statement): boolean {
  return ts.canHaveModifiers(st) && (ts.getModifiers(st) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword);
}

export function census(typesPath: string, typesText: string, others: SourceText[]): Census {
  const tsf = parse(typesPath, typesText);
  const reexports = tsf.statements.flatMap((s) => ts.isExportDeclaration(s) && s.moduleSpecifier ? [s.getText(tsf).replace(/\s+/g, " ")] : []);
  // `export { A, B }` (no module) exports local declarations by name.
  const listed = new Set(tsf.statements.flatMap((s) => ts.isExportDeclaration(s) && !s.moduleSpecifier && s.exportClause && ts.isNamedExports(s.exportClause) ? s.exportClause.elements.map((e) => (e.propertyName ?? e.name).text) : []));
  const decls = tsf.statements.flatMap((s) => declNames(s).map((n) => ({ name: n, node: s, exported: isExported(s) || listed.has(n) })));
  // A listed name that no top-level declaration of types.ts declares can only be an imported one: import-then-re-export, a shim by another route.
  const declared = new Set(decls.map((d) => d.name));
  for (const n of listed) if (!declared.has(n)) reexports.push(`export { ${n} } of an imported name`);
  const exports = decls.filter((d) => d.exported).map((d) => d.name);
  const exportSet = new Set(exports);
  const referencers: Map<string, Set<string>> = new Map(exports.map((e) => [e, new Set<string>()]));
  for (const d of decls) {
    const visit = (n: ts.Node): void => {
      if (ts.isIdentifier(n) && exportSet.has(n.text) && n.text !== d.name) referencers.get(n.text)?.add(d.name);
      ts.forEachChild(n, visit);
    };
    visit(d.node);
  }
  const importers: Map<string, Set<string>> = new Map(exports.map((e) => [e, new Set<string>()]));
  const namespaceImports: string[] = [];
  for (const o of others) {
    if (nodePath.resolve(o.path) === nodePath.resolve(typesPath)) continue;
    const isTypes = (spec: string): boolean => spec.startsWith(".") && nodePath.resolve(nodePath.dirname(o.path), spec.replace(/\.js$/, ".ts")) === nodePath.resolve(typesPath);
    const note = (name: string): void => { importers.get(name)?.add(o.path); };
    const visit = (n: ts.Node): void => {
      if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && isTypes(n.moduleSpecifier.text)) {
        const nb = n.importClause?.namedBindings;
        if (nb && ts.isNamedImports(nb)) for (const e of nb.elements) note((e.propertyName ?? e.name).text);
        else if (nb && ts.isNamespaceImport(nb)) namespaceImports.push(o.path);
      }
      if (ts.isExportDeclaration(n) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) && isTypes(n.moduleSpecifier.text)) {
        if (n.exportClause && ts.isNamedExports(n.exportClause)) for (const e of n.exportClause.elements) note((e.propertyName ?? e.name).text);
        else namespaceImports.push(o.path);
      }
      if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument) && ts.isStringLiteral(n.argument.literal) && isTypes(n.argument.literal.text) && n.qualifier) {
        note(n.qualifier.getText());
      }
      ts.forEachChild(n, visit);
    };
    visit(parse(o.path, o.text));
  }
  return { exports, importers, referencers, namespaceImports, reexports };
}

export interface Violation { name: string; rule: "unimported" | "single-consumer"; detail: string }

export function violations(c: Census, isSrc: (file: string) => boolean): Violation[] {
  const out: Violation[] = [];
  const target: Map<string, string> = new Map(); // export name -> the one src file that imports it
  for (const name of c.exports) {
    const files = [...(c.importers.get(name) ?? [])];
    if (files.length === 0) { out.push({ name, rule: "unimported", detail: "no file imports it" }); continue; }
    const srcFiles = files.filter(isSrc);
    if (srcFiles.length === 1) target.set(name, must(srcFiles[0]));
  }
  // Greatest fixpoint: a candidate stays a candidate only while every types.ts declaration that uses it is a candidate for the same file.
  for (let changed = true; changed;) {
    changed = false;
    for (const [name, file] of [...target]) {
      for (const r of c.referencers.get(name) ?? []) if (target.get(r) !== file) { target.delete(name); changed = true; break; }
    }
  }
  for (const [name, file] of target) out.push({ name, rule: "single-consumer", detail: `only ${file} needs it (with what supports it); move it there` });
  return out;
}

function walk(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? (e.name === "node_modules" ? [] : walk(nodePath.join(dir, e.name))) : e.name.endsWith(".ts") ? [nodePath.join(dir, e.name)] : []);
}

describe("domain/types.ts export census (pocg.22)", () => {
  // Daemon src and test, plus every other package's src and test: a relative import from another package would otherwise go uncounted.
  const PACKAGES = nodePath.resolve(SRC, "..", "..");
  const otherDirs = fs.readdirSync(PACKAGES, { withFileTypes: true }).filter((e) => e.isDirectory() && nodePath.join(PACKAGES, e.name) !== nodePath.resolve(SRC, "..")).flatMap((e) => ["src", "test"].map((d) => nodePath.join(PACKAGES, e.name, d))).filter((d) => fs.existsSync(d));
  const files = [...walk(SRC), ...walk(TEST), ...otherDirs.flatMap(walk)].map((p) => ({ path: p, text: fs.readFileSync(p, "utf8") }));
  const live = census(TYPES, fs.readFileSync(TYPES, "utf8"), files);
  const isSrc = (f: string): boolean => f.startsWith(SRC);

  it("reads the real population (positive control: a populated types.ts, importers in src and test)", () => {
    // A floor, not a pin: types.ts shrinks as the C3/T3i units move each context's types to its owner (63 at 45f7503cc, 58 after C3 Agent,
    // 52 at 7fd87aaf0, 38 after 10.19 + 10.20, 35 after 10.21); the control only has to prove the census read a populated file, and `Rig` below proves it read the right one.
    expect(live.exports.length).toBeGreaterThan(20);
    expect(files.length).toBeGreaterThan(2000);
    expect([...live.importers.get("Session") ?? []].some(isSrc)).toBe(true);
    expect([...live.importers.get("Session") ?? []].some((f) => !isSrc(f))).toBe(true);
    expect(live.exports).toContain("Rig");
  });

  it("no namespace import or star re-export of types.ts (it could not be attributed to a name)", () => {
    expect(live.namespaceImports).toEqual([]);
  });

  it("types.ts re-exports nothing: no `export ... from`, no `export *` (a shim for a moved type)", () => {
    expect(live.reexports).toEqual([]);
  });

  it("every export is imported, and none that one src file uses stays here unless types.ts itself uses it", () => {
    expect(violations(live, isSrc)).toEqual([]);
  });

  describe("the instrument, on in-memory sources", () => {
    const T = nodePath.join(SRC, "domain", "types.ts");
    const f = (rel: string, text: string): SourceText => ({ path: nodePath.join(SRC, rel), text });
    const typesText = [
      "export interface Shared { a: string }",
      "export interface Inner { b: string }",
      "export interface Outer { inner: Inner }",
      "export interface Lonely { c: string }",
      "export interface Parent { kid: Kid }",
      "export interface Kid { k: string }",
      "export interface Mom { pup: Pup }",
      "export interface Pup { p: string }",
      "export interface Nobody { d: string }",
      "export interface TypeOnlyUse { e: string }",
      "export interface ByImportType { g: string }",
    ].join("\n");
    const others = [
      f("domain/one.ts", 'import type { Shared, Outer, Lonely, Inner } from "./types.js";'),
      f("domain/two.ts", 'import { type Shared, type Outer } from "./types.js";'),
      f("domain/group.ts", 'import type { Parent, Kid } from "./types.js";'),
      f("domain/mom.ts", 'import type { Mom } from "./types.js";'),
      f("domain/pup.ts", 'import type { Pup } from "./types.js";'),
      f("routes/three.ts", 'let x: import("../domain/types.js").ByImportType; export type { Shared as S } from "../domain/types.js";'),
    ];
    const c = census(T, typesText, others);
    const v = violations(c, (file) => file.startsWith(SRC));

    it("flags an export nobody imports and a lone-consumer export, and nothing else", () => {
      expect(v.map((x) => `${x.rule}:${x.name}`).sort()).toEqual(["single-consumer:ByImportType", "single-consumer:Kid", "single-consumer:Lonely", "single-consumer:Mom", "single-consumer:Parent", "unimported:Nobody", "unimported:TypeOnlyUse"]);
    });
    it("lets a lone-consumer export stay while a declaration bound elsewhere uses it (Inner is used by Outer, which two files import)", () => {
      expect(c.referencers.get("Inner")?.has("Outer")).toBe(true);
      expect(v.some((x) => x.name === "Inner")).toBe(false);
    });
    it("keeps a type whose referencer is bound for a DIFFERENT file (Pup is used by Mom, which goes to mom.ts, so Pup stays)", () => {
      expect(v.some((x) => x.name === "Mom")).toBe(true);
      expect(v.some((x) => x.name === "Pup")).toBe(false);
    });
    it("flags a group whole: Kid is used only by Parent and Parent has one consumer, so both are bound for group.ts", () => {
      expect(v.filter((x) => x.rule === "single-consumer" && ["Parent", "Kid"].includes(x.name))).toHaveLength(2);
    });
    it("counts the import(\"...\").X form and the `export { X } from` form as an import", () => {
      expect(c.importers.get("ByImportType")?.size).toBe(1);
      expect([...(c.importers.get("Shared") ?? [])].some((p) => p.endsWith("three.ts"))).toBe(true);
    });
    it("sees a re-export in types.ts itself, named, type-only and star, and a module-less `export { }` list as exports", () => {
      const r = census(T, 'export type { RestoreOutcome } from "./restore-orchestrator.js";\nexport * from "./rig-expansion-service.js";\nexport { A as AA } from "./x.js";\nconst B = 1, C = 2;\nexport { B, C };\nexport const D = 1, E = 2;', []);
      expect(r.reexports).toHaveLength(3);
      expect(r.exports.sort()).toEqual(["B", "C", "D", "E"]);
    });
    it("sees an import-then-re-export in types.ts, `export { X }` and `export type { X }` of an imported name, and not of a local one", () => {
      const imp = census(T, 'import type { RestoreOutcome } from "./restore-orchestrator.js";\nexport type { RestoreOutcome };\nimport { Q } from "./q.js";\nexport { Q };', []);
      expect(imp.reexports).toHaveLength(2);
      const local = census(T, "interface L { a: string }\nexport { L };", []);
      expect(local.reexports).toEqual([]);
      expect(local.exports).toEqual(["L"]);
    });
    it("reports a namespace import", () => {
      const ns = census(T, typesText, [f("domain/ns.ts", 'import * as Types from "./types.js";')]);
      expect(ns.namespaceImports).toHaveLength(1);
    });
  });
});
