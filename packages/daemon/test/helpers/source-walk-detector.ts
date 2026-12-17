/**
 * Source-walk detector (workspaces-ar431).
 *
 * A daemon test that walks a package's `src` tree (lists it, greps it, compiles it, or follows its import graph) is a
 * census: its verdict changes when any source file changes, so it belongs in the set owners and reviewers run at every
 * hand-back. That set is named by file name (`inCensusSet`); `source-walking-census.test.ts` uses this detector to fail
 * when a test outside it walks `src`.
 *
 * Static, by syntax and lexical scope: a walking site counts when a `src` path reaches it, through a literal or a
 * binding whose value carries one (followed through declarations, loop variables, callback parameters, the parameters
 * of functions called with one, and the exports of local test helpers). Out of scope (the bead's threat line): tests
 * that only import from `src` or read named `src` files, and renames or indirection written to evade the rule.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

// One binding to the compiler API: under vitest every `ts.x` on the hot path otherwise costs a module-binding lookup (4x).
const api = ts;

/** How a file walks: a form whose result depends on the whole tree rather than on files it names. */
export type WalkForm =
  | "directory-listing" // readdir, opendir, glob
  | "subprocess-listing" // git ls-files, git grep, grep -r, rg, find
  | "compiler-program" // ts.createProgram, readDirectory, parseJsonConfigFileContent: the compiler lists or follows src
  | "import-closure" // a recursive or worklist read following import specifiers
  | "helper"; // a local test helper export that walks

export interface WalkSite { form: WalkForm; line: number; via?: string }

export interface WalkVerdict { walks: boolean; sites: WalkSite[] }

/** How a helper export walks: on its own (`src`), or on a path it is passed (`param`). */
export type ExportWalk = "src" | "param";

const LISTING_CALLS: ReadonlySet<string> = new Set(["readdirSync", "readdir", "opendirSync", "opendir", "globSync", "glob"]);
const COMPILER_CALLS: ReadonlySet<string> = new Set(["createProgram", "readDirectory", "parseJsonConfigFileContent"]);
const READ_CALLS: ReadonlySet<string> = new Set(["readFileSync", "readFile"]);
const WORKLIST_CALLS: ReadonlySet<string> = new Set(["push", "unshift"]);
const SUBPROCESS_TEXT = /\bls-files\b|\bgit\s+grep\b|^grep$|^rg$|\bgrep\s+-[a-zA-Z]*r|^find$/;
/** A `src` path, or a tsconfig (a program or file list built from one is the tree its `include` names). */
const SRC_PATH = /(?:^|[\\/])src(?:[\\/]|$)|^src$|(?:^|[\\/])tsconfig(?:\.[\w-]+)?\.json$/;
const MODULE_CALLS: ReadonlySet<string> = new Set(["require", "mock", "doMock", "unmock", "importActual", "importMock"]);

type FunctionNode = ts.FunctionDeclaration | ts.FunctionExpression | ts.ArrowFunction | ts.MethodDeclaration;
/** What a binding resolves to: the node that declares it. */
type Declaration = ts.VariableDeclaration | ts.ParameterDeclaration | ts.BindingElement | ts.FunctionDeclaration | ts.ImportSpecifier;

function calleeName(call: ts.CallExpression): string | undefined {
  const e = call.expression;
  if (api.isIdentifier(e)) return e.text;
  if (api.isPropertyAccessExpression(e)) return e.name.text;
  return undefined;
}

function parentOf(n: ts.Node | undefined): ts.Node | undefined {
  return n && !api.isSourceFile(n) ? n.parent : undefined;
}

function isModuleSpecifier(node: ts.Node): boolean {
  const p = parentOf(node);
  if (!p) return false;
  if ((api.isImportDeclaration(p) || api.isExportDeclaration(p)) && p.moduleSpecifier === node) return true;
  if (api.isExternalModuleReference(p)) return true;
  const gp = parentOf(p);
  if (api.isLiteralTypeNode(p) && gp && api.isImportTypeNode(gp)) return true;
  if (api.isCallExpression(p) && p.arguments[0] === node) {
    if (p.expression.kind === api.SyntaxKind.ImportKeyword) return true;
    const name = calleeName(p);
    if (name !== undefined && MODULE_CALLS.has(name)) return true;
  }
  return false;
}

function literalTexts(node: ts.Node): string[] {
  if (api.isStringLiteral(node) || api.isNoSubstitutionTemplateLiteral(node)) return [node.text];
  if (api.isTemplateExpression(node)) return [node.head.text, ...node.templateSpans.map((s) => s.literal.text)];
  return [];
}

function isFunctionNode(node: ts.Node): node is FunctionNode {
  return api.isFunctionDeclaration(node) || api.isFunctionExpression(node) || api.isArrowFunction(node) || api.isMethodDeclaration(node);
}

function some(root: ts.Node, pred: (n: ts.Node) => boolean): boolean {
  let hit = false;
  const visit = (n: ts.Node): void => {
    if (hit) return;
    if (pred(n)) { hit = true; return; }
    api.forEachChild(n, visit);
  };
  visit(root);
  return hit;
}

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

/** The identifiers a binding pattern declares, with the node that declares each. */
function bindingDeclarations(name: ts.BindingName, decl: Declaration, out: Map<string, Declaration>): void {
  if (api.isIdentifier(name)) { out.set(name.text, decl); return; }
  for (const e of name.elements) if (!api.isOmittedExpression(e)) bindingDeclarations(e.name, e, out);
}

/** An identifier in a value position that refers to a binding (not a property name, a key or a label). */
function isReference(id: ts.Identifier): boolean {
  const p = id.parent;
  if (api.isPropertyAccessExpression(p) && p.name === id) return false;
  if (api.isPropertyAssignment(p) && p.name === id) return false;
  if ((api.isVariableDeclaration(p) || api.isParameter(p) || api.isBindingElement(p) || api.isFunctionDeclaration(p)) && p.name === id) return false;
  if (api.isBindingElement(p) && p.propertyName === id) return false;
  if (api.isImportSpecifier(p) || api.isExportSpecifier(p) || api.isImportClause(p)) return false;
  return true;
}

interface Site { form: WalkForm; node: ts.Node; line: number }

/** One file's syntax, read once: its walking sites, scopes, and the declarations whose values carry a `src` path. */
export class FileWalkModel {
  readonly fileName: string;
  readonly sf: ts.SourceFile;
  readonly sites: Site[] = [];
  readonly calls: ts.CallExpression[] = [];
  /** Declarations whose value carries a `src` path. */
  readonly tainted: Set<Declaration> = new Set();
  /** Local test-helper imports: the helper file to its imported bindings (local name to exported name). */
  readonly helperImports: Map<string, Map<string, string>> = new Map();
  private readonly scopes: Map<ts.Node, Map<string, Declaration>> = new Map();
  private readonly refs: Map<ts.Node, { literal: boolean; decls: Declaration[] }> = new Map();

  constructor(fileName: string, source: string) {
    this.fileName = fileName;
    this.sf = api.createSourceFile(fileName, source, api.ScriptTarget.Latest, true);
    this.collect();
    this.propagate();
  }

  /** The declarations a scope-bearing node introduces directly. */
  private scopeOf(node: ts.Node): Map<string, Declaration> | undefined {
    const cached = this.scopes.get(node);
    if (cached) return cached;
    const out: Map<string, Declaration> = new Map();
    const statements = (api.isSourceFile(node) || api.isBlock(node) || api.isModuleBlock(node) || api.isCaseClause(node) || api.isDefaultClause(node)) ? node.statements : undefined;
    if (statements) {
      for (const stmt of statements) {
        if (api.isVariableStatement(stmt)) for (const d of stmt.declarationList.declarations) bindingDeclarations(d.name, d, out);
        else if (api.isFunctionDeclaration(stmt) && stmt.name) out.set(stmt.name.text, stmt);
        else if (api.isImportDeclaration(stmt) && stmt.importClause?.namedBindings && api.isNamedImports(stmt.importClause.namedBindings)) {
          for (const e of stmt.importClause.namedBindings.elements) out.set(e.name.text, e);
        }
      }
    } else if (isFunctionNode(node)) {
      for (const p of node.parameters) bindingDeclarations(p.name, p, out);
    } else if ((api.isForOfStatement(node) || api.isForInStatement(node) || api.isForStatement(node)) && node.initializer && api.isVariableDeclarationList(node.initializer)) {
      for (const d of node.initializer.declarations) bindingDeclarations(d.name, d, out);
    } else if (api.isCatchClause(node) && node.variableDeclaration) {
      bindingDeclarations(node.variableDeclaration.name, node.variableDeclaration, out);
    } else {
      return undefined;
    }
    this.scopes.set(node, out);
    return out;
  }

  /** The declaration an identifier refers to, by lexical scope. */
  resolve(id: ts.Identifier): Declaration | undefined {
    for (let n = parentOf(id); n; n = parentOf(n)) {
      const decl = this.scopeOf(n)?.get(id.text);
      if (decl) return decl;
    }
    return undefined;
  }

  /** The function a call's callee resolves to in this file, if any. */
  private calleeFunction(call: ts.CallExpression): FunctionNode | undefined {
    return api.isIdentifier(call.expression) ? this.functionNamed(call.expression) : undefined;
  }

  /** The function an identifier names in this file, if any. */
  private functionNamed(id: ts.Identifier): FunctionNode | undefined {
    const decl = this.resolve(id);
    if (!decl) return undefined;
    if (api.isFunctionDeclaration(decl)) return decl;
    if (api.isVariableDeclaration(decl) && decl.initializer && isFunctionNode(decl.initializer)) return decl.initializer;
    return undefined;
  }

  private collect(): void {
    const sf = this.sf;
    const visit = (node: ts.Node): void => {
      if (api.isCallExpression(node)) {
        this.calls.push(node);
        const name = calleeName(node);
        if (name !== undefined && LISTING_CALLS.has(name)) this.sites.push({ form: "directory-listing", node, line: lineOf(sf, node) });
        if (name !== undefined && COMPILER_CALLS.has(name)) this.sites.push({ form: "compiler-program", node, line: lineOf(sf, node) });
      }
      if ((api.isWhileStatement(node) || api.isDoStatement(node) || api.isForStatement(node))
        && some(node.statement, (n) => api.isCallExpression(n) && READ_CALLS.has(calleeName(n) ?? ""))
        && some(node.statement, (n) => api.isCallExpression(n) && WORKLIST_CALLS.has(calleeName(n) ?? ""))) {
        this.sites.push({ form: "import-closure", node, line: lineOf(sf, node) });
      }
      if (!isModuleSpecifier(node) && literalTexts(node).some((t) => SUBPROCESS_TEXT.test(t))) {
        // The listing is the subprocess call the literal is an argument of; its other arguments say what it lists.
        const call = api.findAncestor(node.parent, api.isCallExpression) ?? node;
        this.sites.push({ form: "subprocess-listing", node: call, line: lineOf(sf, node) });
      }
      api.forEachChild(node, visit);
    };
    visit(sf);
    // A function that reads a file and calls itself follows the graph it reads.
    for (const call of this.calls) {
      const fn = this.calleeFunction(call);
      if (fn && call.pos >= fn.pos && call.end <= fn.end && some(fn, (n) => api.isCallExpression(n) && READ_CALLS.has(calleeName(n) ?? ""))
        && !this.sites.some((s) => s.node === fn)) {
        this.sites.push({ form: "import-closure", node: fn, line: lineOf(sf, fn) });
      }
    }
    for (const stmt of sf.statements) {
      if (!api.isImportDeclaration(stmt) || !api.isStringLiteral(stmt.moduleSpecifier) || stmt.importClause?.phaseModifier === api.SyntaxKind.TypeKeyword) continue;
      const spec = stmt.moduleSpecifier.text;
      if (!spec.startsWith("./helpers/")) continue;
      const bindings = stmt.importClause?.namedBindings;
      if (!bindings || !api.isNamedImports(bindings)) continue;
      const names: Map<string, string> = new Map();
      for (const e of bindings.elements) if (!e.isTypeOnly) names.set(e.name.text, (e.propertyName ?? e.name).text);
      if (names.size > 0) this.helperImports.set(path.resolve(path.dirname(this.fileName), spec.replace(/\.js$/, ".ts")), names);
    }
  }

  /** A top-level function this file exports. */
  private isExported(fn: FunctionNode): boolean {
    const fnParent = parentOf(fn);
    const stmt = api.isFunctionDeclaration(fn) ? fn : fnParent && api.isVariableDeclaration(fnParent) ? parentOf(parentOf(fnParent)) : undefined;
    return stmt !== undefined && stmt.parent === this.sf && api.canHaveModifiers(stmt) && (api.getModifiers(stmt) ?? []).some((m) => m.kind === api.SyntaxKind.ExportKeyword);
  }

  /** A `src` path appears in `node`: a literal naming one, or a reference to a tainted declaration. */
  mentionsSrc(node: ts.Node): boolean {
    const refs = this.refsOf(node);
    return refs.literal || refs.decls.some((d) => this.tainted.has(d));
  }

  /** What a subtree can carry a `src` path through, read once: a `src` literal, and the declarations it references. */
  private refsOf(node: ts.Node): { literal: boolean; decls: Declaration[] } {
    const cached = this.refs.get(node);
    if (cached) return cached;
    let literal = false;
    const decls: Set<Declaration> = new Set();
    const visit = (n: ts.Node): void => {
      if (!literal && literalTexts(n).some((t) => SRC_PATH.test(t)) && !isModuleSpecifier(n)) literal = true;
      if (api.isIdentifier(n) && isReference(n)) {
        const decl = this.resolve(n);
        if (decl) decls.add(decl);
      }
      api.forEachChild(n, visit);
    };
    visit(node);
    const out = { literal, decls: [...decls] };
    this.refs.set(node, out);
    return out;
  }

  private taint(decl: Declaration): boolean {
    if (this.tainted.has(decl)) return false;
    this.tainted.add(decl);
    return true;
  }

  private taintBinding(name: ts.BindingName, decl: Declaration): boolean {
    const out: Map<string, Declaration> = new Map();
    bindingDeclarations(name, decl, out);
    let changed = false;
    for (const d of out.values()) if (this.taint(d)) changed = true;
    return changed;
  }

  /** Spread taint to a fixpoint: declarations, loop variables, callback parameters, and called functions' parameters. */
  private propagate(): void {
    const decls: ts.VariableDeclaration[] = [];
    const loops: (ts.ForOfStatement | ts.ForInStatement)[] = [];
    const visit = (n: ts.Node): void => {
      if (api.isVariableDeclaration(n) && n.initializer && !isFunctionNode(n.initializer)) decls.push(n);
      if (api.isForOfStatement(n) || api.isForInStatement(n)) loops.push(n);
      api.forEachChild(n, visit);
    };
    visit(this.sf);
    for (let changed = true; changed;) {
      changed = false;
      for (const d of decls) if (d.initializer && this.mentionsSrc(d.initializer) && this.taintBinding(d.name, d)) changed = true;
      for (const loop of loops) {
        if (!api.isVariableDeclarationList(loop.initializer) || !this.mentionsSrc(loop.expression)) continue;
        for (const d of loop.initializer.declarations) if (this.taintBinding(d.name, d)) changed = true;
      }
      for (const call of this.calls) {
        // roots.flatMap((root) => ...): a callback over a src-carrying receiver gets src in its parameters.
        if (api.isPropertyAccessExpression(call.expression) && this.mentionsSrc(call.expression.expression)) {
          for (const a of call.arguments) {
            // An inline callback, or a function passed by name: roots.flatMap(filesIn).
            const fn = isFunctionNode(a) ? a : api.isIdentifier(a) ? this.functionNamed(a) : undefined;
            for (const p of fn?.parameters ?? []) if (this.taintBinding(p.name, p)) changed = true;
          }
        }
        // walk(SRC): the parameter a src-carrying argument binds to carries it. Not into an export: each importer's
        // call decides what an exported function walks (exportWalks), so one caller here must not taint it for all.
        const fn = this.calleeFunction(call);
        if (!fn || this.isExported(fn)) continue;
        call.arguments.forEach((arg, i) => {
          const param = fn.parameters[Math.min(i, fn.parameters.length - 1)];
          if (param && this.mentionsSrc(arg) && this.taintBinding(param.name, param)) changed = true;
        });
      }
    }
  }

  /** A `src` path reaches this site: in its own syntax (arguments, loop body), or as the parameter of a closure walk. */
  siteWalksSrc(site: Site): boolean {
    if (isFunctionNode(site.node)) return site.node.parameters.some((p) => this.tainted.has(p)) || this.mentionsSrc(site.node);
    return this.mentionsSrc(site.node);
  }

  /** How each exported name walks, following calls between this file's top-level declarations. */
  exportWalks(): Map<string, ExportWalk> {
    const top: Map<string, ts.Node> = new Map();
    const exported: Set<string> = new Set();
    for (const stmt of this.sf.statements) {
      const isExported = api.canHaveModifiers(stmt) && (api.getModifiers(stmt) ?? []).some((m) => m.kind === api.SyntaxKind.ExportKeyword);
      if (api.isFunctionDeclaration(stmt) && stmt.name) {
        top.set(stmt.name.text, stmt);
        if (isExported) exported.add(stmt.name.text);
      } else if (api.isVariableStatement(stmt)) {
        for (const d of stmt.declarationList.declarations) {
          if (!api.isIdentifier(d.name) || !d.initializer) continue;
          top.set(d.name.text, d.initializer);
          if (isExported) exported.add(d.name.text);
        }
      }
    }
    const memo: Map<string, ExportWalk | null> = new Map();
    const walkOf = (name: string, stack: Set<string>): ExportWalk | null => {
      if (memo.has(name)) return memo.get(name) ?? null;
      const body = top.get(name);
      if (!body || stack.has(name)) return null;
      stack.add(name);
      let result: ExportWalk | null = null;
      for (const site of this.sites) {
        if (site.node.pos < body.pos || site.node.end > body.end) continue;
        result = this.siteWalksSrc(site) ? "src" : "param";
        if (result === "src") break;
      }
      if (result !== "src") {
        for (const call of this.calls) {
          if (call.pos < body.pos || call.end > body.end || !api.isIdentifier(call.expression)) continue;
          const callee = call.expression.text;
          if (callee === name || !top.has(callee)) continue;
          const inner = walkOf(callee, stack);
          if (inner === "src" || (inner === "param" && call.arguments.some((a) => this.mentionsSrc(a)))) { result = "src"; break; }
          if (inner === "param") result = "param";
        }
      }
      stack.delete(name);
      memo.set(name, result);
      return result;
    };
    const out: Map<string, ExportWalk> = new Map();
    for (const name of exported) {
      const w = walkOf(name, new Set());
      if (w) out.set(name, w);
    }
    return out;
  }
}

function defaultRead(file: string): string | undefined {
  try { return readFileSync(file, "utf8"); } catch { return undefined; }
}

/** Reads each local helper's export walks once. */
export class HelperWalks {
  private readonly cache: Map<string, Map<string, ExportWalk>> = new Map();
  private readonly read: (file: string) => string | undefined;
  constructor(read: (file: string) => string | undefined = defaultRead) { this.read = read; }
  of(file: string): Map<string, ExportWalk> {
    let walks = this.cache.get(file);
    if (!walks) {
      const text = this.read(file);
      walks = text === undefined ? new Map() : new FileWalkModel(file, text).exportWalks();
      this.cache.set(file, walks);
    }
    return walks;
  }
}

/** Does this test file walk a `src` tree, itself or through a local test helper it calls? */
export function testWalksSource(fileName: string, source: string, helpers: HelperWalks = new HelperWalks()): WalkVerdict {
  const model = new FileWalkModel(fileName, source);
  const sites: WalkSite[] = model.sites.filter((s) => model.siteWalksSrc(s)).map((s) => ({ form: s.form, line: s.line }));
  for (const [helper, names] of model.helperImports) {
    const walks = helpers.of(helper);
    for (const call of model.calls) {
      if (!api.isIdentifier(call.expression)) continue;
      const exported = names.get(call.expression.text);
      const how = exported === undefined ? undefined : walks.get(exported);
      if (how === "src" || (how === "param" && call.arguments.some((a) => model.mentionsSrc(a)))) {
        sites.push({ form: "helper", line: lineOf(model.sf, call), via: `${path.basename(helper)}#${exported ?? ""}` });
      }
    }
  }
  return { walks: sites.length > 0, sites };
}

/** The census set owners and reviewers run at hand-back (CULTURE, "Where the full suite runs"), by file name. */
export function inCensusSet(testFile: string): boolean {
  const base = path.basename(testFile);
  return base.includes("census") || base.endsWith("-wiring.test.ts") || base === "fork-hexagonal-boundary.test.ts";
}
