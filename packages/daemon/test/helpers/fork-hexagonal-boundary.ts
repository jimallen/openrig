/**
 * FORK-OWNED (jimallen/openrig; not in upstream mvschwarz/openrig). OF-223: the hexagonal boundary of the daemon's domain.
 * The rule, and the procedure for porting upstream code, are in local/architecture/hexagonal-boundary.md. The census test is
 * test/fork-hexagonal-boundary.test.ts; the baseline is local/architecture/hexagonal-baseline.txt.
 *
 * Instrument: the TypeScript compiler's parser over every file under packages/daemon/src/domain that the daemon's
 * tsconfig compiles (a positional predicate: the folder and the build's own file set, not a list of files). Only syntax that loads or names a module is read, so a module name that
 * appears in a string, a template or a comment is never counted. Forms read:
 *   static `import`, side-effect `import "x"`, `import type`, inline `type` specifiers, `export ... from`,
 *   `export * from`, `import x = require("x")`, dynamic `import("x")`, `require("x")`, and the type-position
 *   `import("x").T`. A dynamic import or require whose argument is not a string literal cannot be resolved; it is
 *   reported as `unresolved` so the census can pin that there are none.
 *
 * A violation is one (file, target, kind) triple; several statements of the same kind collapse into one, so a baseline
 * line survives edits that only move or split statements.
 *
 * Run as a script (from the repository root); `sync` is for porting an upstream change:
 *   node --import tsx packages/daemon/test/helpers/fork-hexagonal-boundary.ts check
 *   node --import tsx packages/daemon/test/helpers/fork-hexagonal-boundary.ts sync --upstream <a local commit with upstream's code>
 * In the fork's clones `origin` is the fork, so `sync` and `init` need an explicit --upstream there (workspaces-3bz): the fork
 * base FORK_BASE, or a local ref someone gave this clone. This tool never fetches anything.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import ts from "typescript";
import { must } from "./must.js";

export const REPO_ROOT: string = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
export const DAEMON_ROOT: string = path.join(REPO_ROOT, "packages/daemon");
export const DOMAIN_DIR = "src/domain";
export const BASELINE_PATH: string = path.join(REPO_ROOT, "local/architecture/hexagonal-baseline.txt");
export const RULE_DOC = "local/architecture/hexagonal-boundary.md";
export const SYNC_COMMAND = "node --import tsx packages/daemon/test/helpers/fork-hexagonal-boundary.ts sync";

export type ImportKind = "value" | "type";
export type ImportForm = "import" | "import-type" | "export-from" | "import-equals" | "dynamic-import" | "require" | "type-position-import" | "global-reference";
export interface ImportEdge { specifier: string; kind: ImportKind; form: ImportForm; line: number }
export interface UnresolvedImport { form: "dynamic-import" | "require"; line: number; text: string }

/** Lossless AST prefilter: any TS identifier or string/template literal decoding to an ASCII target word either contains the word literally or contains a backslash escape outside ordinary single-char control/quote escapes (`' " \ b f n r t v`), covering `\u`, `\x`, octal, all line continuations (`\n`/`\r`/LS/PS), and ECMA-262 NonEscapeCharacter identity escapes. */
const STRING_ESCAPE_RE = /\\[^'"\\bfnrtv]/;

function scanImportsFromSourceFile(sf: ts.SourceFile): { edges: ImportEdge[]; unresolved: UnresolvedImport[] } {
  const edges: ImportEdge[] = [];
  const unresolved: UnresolvedImport[] = [];
  const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const add = (spec: ts.Node, kind: ImportKind, form: ImportForm, at: ts.Node): void => {
    if (ts.isStringLiteralLike(spec)) edges.push({ specifier: spec.text, kind, form, line: lineOf(at) });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      // `import "x"` loads x; `import type` loads nothing; `import { type A, type B }` is elided (isolatedModules, no
      // verbatimModuleSyntax in tsconfig.base.json), so it names x only for the type checker.
      let kind: ImportKind = "value";
      if ((clause?.phaseModifier === ts.SyntaxKind.TypeKeyword)) kind = "type";
      else if (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)
        && clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every((e) => e.isTypeOnly)) kind = "type";
      add(node.moduleSpecifier, kind, kind === "type" ? "import-type" : "import", node);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier) {
      const clause = node.exportClause;
      const allTypes = node.isTypeOnly || (clause !== undefined && ts.isNamedExports(clause) && clause.elements.length > 0 && clause.elements.every((e) => e.isTypeOnly));
      add(node.moduleSpecifier, allTypes ? "type" : "value", "export-from", node);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      add(node.moduleReference.expression, node.isTypeOnly ? "type" : "value", "import-equals", node);
    } else if (ts.isImportTypeNode(node)) {
      const arg = node.argument;
      if (ts.isLiteralTypeNode(arg)) add(arg.literal, "type", "type-position-import", node);
    } else if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const form = callee.kind === ts.SyntaxKind.ImportKeyword ? "dynamic-import" : ts.isIdentifier(callee) && callee.text === "require" ? "require" : null;
      if (form !== null) {
        const arg = node.arguments[0];
        if (arg && ts.isStringLiteralLike(arg)) add(arg, "value", form, node);
        else unresolved.push({ form, line: lineOf(node), text: node.getText(sf).slice(0, 120) });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { edges, unresolved };
}

/** Every module a source file loads or names, by syntax. Strings and comments are never read as imports. */
export function scanImports(fileName: string, source: string): { edges: ImportEdge[]; unresolved: UnresolvedImport[] } {
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind(fileName));
  return scanImportsFromSourceFile(sf);
}

function scanGlobalFetchFromSourceFile(sf: ts.SourceFile, source: string): number[] {
  if (!source.includes("fetch") && !STRING_ESCAPE_RE.test(source)) return [];
  const lines: Set<number> = new Set();
  const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const visit = (node: ts.Node): void => {
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return; // a type position names no value
    if (ts.isIdentifier(node) && node.text === "fetch" && isGlobalValueReference(node)) lines.add(lineOf(node));
    if (ts.isPropertyAccessExpression(node) && node.name.text === "fetch" && isGlobalReceiver(node.expression)) lines.add(lineOf(node));
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "fetch"
      && isGlobalReceiver(node.expression)) lines.add(lineOf(node));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return [...lines].sort((a, b) => a - b);
}

/**
 * workspaces-o9o.183: every line where a source file reaches the GLOBAL fetch as a value: a call `fetch(...)`, passing or storing
 * it (`opts.fetchImpl ?? fetch`, `{ fetch }`), and `globalThis.fetch` / `globalThis["fetch"]` (or `global`, `self`, `window`).
 * Not counted: a name in a type position (`typeof fetch` names a shape, not the I/O), a property named fetch (`deps.fetch(...)`,
 * `{ fetch: f }`, `interface X { fetch: ... }`), and a `fetch` bound in an enclosing scope (a parameter, a variable, a function,
 * a class or an import of that name), which is not the global. Read by the parser, so a string or a comment never counts.
 */
export function scanGlobalFetch(fileName: string, source: string): number[] {
  if (!source.includes("fetch") && !STRING_ESCAPE_RE.test(source)) return [];
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind(fileName));
  return scanGlobalFetchFromSourceFile(sf, source);
}

function isGlobalReceiver(expr: ts.Expression): boolean {
  return ts.isIdentifier(expr) && GLOBAL_RECEIVERS.has(expr.text) && !declaredInScope(expr, expr.text);
}

/** An identifier `name` used as a value that resolves to no binding in scope, so to the global. */
function isGlobalValueReference(id: ts.Identifier, name = id.text): boolean {
  const parent = id.parent;
  // A name, not a use: x.fetch, { fetch: v }, fetch() {}, interface/class members, declarations, labels, import/export names.
  if (ts.isPropertyAccessExpression(parent) && parent.name === id) return false;
  if (ts.isQualifiedName(parent) && parent.right === id) return false;
  if ((ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) || ts.isPropertySignature(parent) || ts.isMethodDeclaration(parent)
    || ts.isMethodSignature(parent) || ts.isGetAccessorDeclaration(parent) || ts.isSetAccessorDeclaration(parent) || ts.isEnumMember(parent)
    || ts.isPropertyAccessChain(parent)) && parent.name === id) return false;
  if ((ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent) || ts.isFunctionExpression(parent)
    || ts.isClassDeclaration(parent) || ts.isClassExpression(parent) || ts.isBindingElement(parent)) && parent.name === id) return false;
  if (ts.isBindingElement(parent) && parent.propertyName === id) return false;
  if (ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) return false;
  if (ts.isLabeledStatement(parent) || ts.isBreakOrContinueStatement(parent)) return false;
  return !declaredInScope(id, name);
}

/** Whether a binding of `name` is declared in a scope enclosing `node` (parameters, var/let/const, functions, classes, imports). */
function declaredInScope(node: ts.Node, name: string): boolean {
  const binds = (n: ts.BindingName): boolean => ts.isIdentifier(n) ? n.text === name
    : n.elements.some((e) => !ts.isOmittedExpression(e) && binds(e.name));
  const declaresIn = (statements: ts.NodeArray<ts.Statement>): boolean => statements.some((st) =>
    (ts.isVariableStatement(st) && st.declarationList.declarations.some((d) => binds(d.name)))
    || ((ts.isFunctionDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st)) && st.name?.text === name)
    || (ts.isImportDeclaration(st) && importBinds(st, name)));
  const parentOf = (n: ts.Node): ts.Node | undefined => (ts.isSourceFile(n) ? undefined : n.parent);
  for (let at: ts.Node | undefined = parentOf(node); at; at = parentOf(at)) {
    if (ts.isFunctionLike(at) && at.parameters.some((p) => binds(p.name))) return true;
    if ((ts.isFunctionExpression(at) || ts.isClassExpression(at)) && at.name?.text === name) return true;
    if ((ts.isBlock(at) || ts.isSourceFile(at) || ts.isModuleBlock(at) || ts.isCaseClause(at) || ts.isDefaultClause(at)) && declaresIn(at.statements)) return true;
    if ((ts.isForStatement(at) || ts.isForInStatement(at) || ts.isForOfStatement(at)) && at.initializer && ts.isVariableDeclarationList(at.initializer)
      && at.initializer.declarations.some((d) => binds(d.name))) return true;
    if (ts.isCatchClause(at) && at.variableDeclaration && binds(at.variableDeclaration.name)) return true;
  }
  return false;
}

function importBinds(decl: ts.ImportDeclaration, name: string): boolean {
  const clause = decl.importClause;
  if (!clause) return false;
  if (clause.name?.text === name) return true;
  const nb = clause.namedBindings;
  if (!nb) return false;
  return ts.isNamespaceImport(nb) ? nb.name.text === name : nb.elements.some((e) => e.name.text === name);
}

/** Closed allowlist of Node built-in modules permitted in src/domain (workspaces-j8q5z, workspaces-4irw9).
 *  Every other Node built-in (`node:*` or bare form from `module.builtinModules`) is forbidden by default as
 *  infrastructure (`domain-imports-infrastructure`), including `node:perf_hooks` and `node:timers/promises`
 *  (dropped in workspaces-4irw9 after moving behind MonotonicClock, EventLoopProbe, and LoopYield ports). */
export const ALLOWED_DOMAIN_NODE_BUILTINS: ReadonlySet<string> = new Set([
  "node:path",
  "node:path/posix",
  "node:crypto",
  "node:buffer",
  "node:string_decoder",
  "node:util",
  "node:url",
]);

const ALL_NODE_BUILTINS: ReadonlySet<string> = new Set(
  builtinModules.map((m) => (m.startsWith("node:") ? m : `node:${m}`)),
);

const INFRASTRUCTURE_PACKAGES: ReadonlySet<string> = new Set([
  "better-sqlite3",
  "hono",
]);

/** Infrastructure modules the domain may not import, by the name the scan normalises a specifier to:
 *  `better-sqlite3`, `hono`, and every Node built-in outside `ALLOWED_DOMAIN_NODE_BUILTINS`. */
export const INFRASTRUCTURE_MODULES: ReadonlySet<string> = new Set([
  ...INFRASTRUCTURE_PACKAGES,
  ...[...ALL_NODE_BUILTINS].filter((m) => !ALLOWED_DOMAIN_NODE_BUILTINS.has(m)),
]);

/** True when a raw non-relative import specifier names a forbidden infrastructure package or Node built-in.
 *  Default-deny over all `node:` specifiers and all bare Node built-ins (`module.builtinModules`) outside
 *  `ALLOWED_DOMAIN_NODE_BUILTINS`. */
export function isForbiddenInfrastructureSpecifier(specifier: string): boolean {
  const bare = normaliseBareSpecifier(specifier);
  if (INFRASTRUCTURE_PACKAGES.has(bare)) return true;
  if (ALLOWED_DOMAIN_NODE_BUILTINS.has(bare)) return false;
  if (specifier.startsWith("node:")) return true;
  if (ALL_NODE_BUILTINS.has(bare)) return true;
  const root = specifier.split("/")[0] ?? "";
  return root.length > 0 && ALL_NODE_BUILTINS.has(`node:${root}`);
}

export type BoundaryRule =
  | "domain-imports-adapter"
  | "domain-imports-db"
  | "domain-imports-infrastructure"
  | "domain-reaches-infrastructure"
  | "domain-uses-global-fetch"
  | "domain-constructs-http-message"
  | "domain-imports-routes"
  | "adapter-imports-routes";

/** workspaces-o9o.183: the target a domain file's use of the global fetch is recorded under. HTTP from the domain is I/O with no
 *  import to show it, so the import scan alone let it pass; this pseudo-target puts it in the same shrink-only baseline. */
export const GLOBAL_FETCH = "global:fetch";

/** workspaces-ktio: pseudo-targets for ordinary Response / Request construction under src/domain (HTTP messages belong at the edge). */
export const GLOBAL_RESPONSE = "global:Response";
export const GLOBAL_REQUEST = "global:Request";

function scanHttpMessageConstructionFromSourceFile(sf: ts.SourceFile, source: string): { responseLines: number[]; requestLines: number[] } {
  if (!source.includes("Response") && !source.includes("Request") && !STRING_ESCAPE_RE.test(source)) {
    return { responseLines: [], requestLines: [] };
  }
  const responseLines: Set<number> = new Set();
  const requestLines: Set<number> = new Set();
  const globalReceiverAliases: Set<string> = new Set();
  const lineOf = (node: ts.Node): number => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const record = (name: "Response" | "Request", node: ts.Node): void => {
    if (name === "Response") responseLines.add(lineOf(node));
    else requestLines.add(lineOf(node));
  };
  const isReceiver = (expr: ts.Expression): boolean =>
    isGlobalReceiver(expr) || (ts.isIdentifier(expr) && globalReceiverAliases.has(expr.text));

  const collectAliases = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isReceiver(node.initializer)) {
      globalReceiverAliases.add(node.name.text);
    }
    ts.forEachChild(node, collectAliases);
  };
  collectAliases(sf);

  const bindingPropName = (el: ts.BindingElement): string | null => {
    const key = el.propertyName ?? el.name;
    if (ts.isIdentifier(key)) return key.text;
    if (ts.isStringLiteralLike(key)) return key.text;
    if (ts.isComputedPropertyName(key) && ts.isStringLiteralLike(key.expression)) return key.expression.text;
    return null;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
    if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
    if (ts.isIdentifier(node) && (node.text === "Response" || node.text === "Request") && isGlobalValueReference(node, node.text)) {
      record(node.text, node);
    } else if (ts.isPropertyAccessExpression(node) && (node.name.text === "Response" || node.name.text === "Request") && isReceiver(node.expression)) {
      record(node.name.text, node);
    } else if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
      && (node.argumentExpression.text === "Response" || node.argumentExpression.text === "Request")
      && isReceiver(node.expression)) {
      record(node.argumentExpression.text, node);
    } else if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && isReceiver(node.initializer)) {
      for (const el of node.name.elements) {
        const key = bindingPropName(el);
        if (key === "Response" || key === "Request") record(key, el);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return {
    responseLines: [...responseLines].sort((a, b) => a - b),
    requestLines: [...requestLines].sort((a, b) => a - b),
  };
}

/**
 * workspaces-ktio: every line where ordinary domain code reaches or builds the global HTTP `Response` or `Request` as a value:
 * direct construction (`new Response(...)`, `Response.json(...)`, `new Request(...)`), aliasing (`const R = Response; R.json(...)`,
 * `{ Response }`, `const { Response } = globalThis`), `globalThis.Response` / `window.Response` / `self.Request` / `global.Response`,
 * and element access (`globalThis["Response"]["json"](...)`, `Response["json"](...)`, including through a local `const g = globalThis` alias).
 * Not counted: type positions (`Promise<Response>`, `Pick<Response, "body">`, `RequestInit`, `interface ...`, `type ...`), strings,
 * comments, property names (`x.Response`), and locally shadowed declarations (`class Response {}`).
 */
export function scanHttpMessageConstruction(fileName: string, source: string): { responseLines: number[]; requestLines: number[] } {
  if (!source.includes("Response") && !source.includes("Request") && !STRING_ESCAPE_RE.test(source)) {
    return { responseLines: [], requestLines: [] };
  }
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind(fileName));
  return scanHttpMessageConstructionFromSourceFile(sf, source);
}

/** The receivers through which the global fetch is reached by name: `globalThis.fetch` and its aliases. */
const GLOBAL_RECEIVERS: ReadonlySet<string> = new Set(["globalThis", "global", "self", "window"]);

/** `fs` and `node:fs` are one module; a subpath of better-sqlite3 is better-sqlite3; hono, hono/*, and @hono/* normalise to hono. */
export function normaliseBareSpecifier(spec: string): string {
  if (spec === "better-sqlite3" || spec.startsWith("better-sqlite3/")) return "better-sqlite3";
  if (spec === "hono" || spec.startsWith("hono/") || spec.startsWith("@hono/")) return "hono";
  return spec.startsWith("node:") ? spec : `node:${spec}`;
}

/**
 * The target of an edge, relative to packages/daemon, and the rule it breaks; null when the edge is allowed.
 * `file` is relative to packages/daemon (`src/domain/x.ts`).
 */
/** workspaces-pocg.16: src/routes is the driving side (HTTP); nothing the domain or an adapter is built from may depend on it. */
export const isRoutesTarget = (target: string): boolean => target === "src/routes" || target.startsWith("src/routes/");

export function classifyEdge(file: string, specifier: string): { target: string; rule: BoundaryRule } | null {
  if (specifier.startsWith(".")) {
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier));
    if (target === "src/adapters" || target.startsWith("src/adapters/")
      || target === "src/middleware" || target.startsWith("src/middleware/")) return { target, rule: "domain-imports-adapter" };
    if (target === "src/db" || target.startsWith("src/db/")) return { target, rule: "domain-imports-db" };
    if (isRoutesTarget(target)) return { target, rule: "domain-imports-routes" };
    return null;
  }
  return isForbiddenInfrastructureSpecifier(specifier)
    ? { target: normaliseBareSpecifier(specifier), rule: "domain-imports-infrastructure" }
    : null;
}

export interface Violation {
  file: string; target: string; kind: ImportKind; rule: BoundaryRule; lines: number[]; forms: ImportForm[];
  /** domain-reaches-infrastructure only: the infrastructure modules the module imported by `target` imports; empty when
   *  `target` resolves to no compiled file (the scan cannot show it free of I/O, so it fails closed). */
  reaches?: string[];
}
export const violationKey = (v: { file: string; target: string; kind: ImportKind }): string => `${v.file} ${v.target} ${v.kind}`;

function analyzeDomainSource(file: string, source: string): { violations: Violation[]; unresolved: UnresolvedImport[]; edges: ImportEdge[] } {
  const needsParentNodes = source.includes("fetch") || source.includes("Response") || source.includes("Request") || STRING_ESCAPE_RE.test(source);
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, needsParentNodes, scriptKind(file));
  const { edges, unresolved } = scanImportsFromSourceFile(sf);
  const byKey: Map<string, Violation> = new Map();
  for (const edge of edges) {
    const hit = classifyEdge(file, edge.specifier);
    if (!hit) continue;
    const v = { file, target: hit.target, kind: edge.kind, rule: hit.rule, lines: [] as number[], forms: [] as ImportForm[] };
    const existing = byKey.get(violationKey(v)) ?? v;
    existing.lines.push(edge.line);
    if (!existing.forms.includes(edge.form)) existing.forms.push(edge.form);
    byKey.set(violationKey(v), existing);
  }
  const fetchLines = scanGlobalFetchFromSourceFile(sf, source);
  if (fetchLines.length > 0) {
    const v: Violation = { file, target: GLOBAL_FETCH, kind: "value", rule: "domain-uses-global-fetch", lines: fetchLines, forms: ["global-reference"] };
    byKey.set(violationKey(v), v);
  }
  const httpMsg = scanHttpMessageConstructionFromSourceFile(sf, source);
  if (httpMsg.responseLines.length > 0) {
    const v: Violation = { file, target: GLOBAL_RESPONSE, kind: "value", rule: "domain-constructs-http-message", lines: httpMsg.responseLines, forms: ["global-reference"] };
    byKey.set(violationKey(v), v);
  }
  if (httpMsg.requestLines.length > 0) {
    const v: Violation = { file, target: GLOBAL_REQUEST, kind: "value", rule: "domain-constructs-http-message", lines: httpMsg.requestLines, forms: ["global-reference"] };
    byKey.set(violationKey(v), v);
  }
  return { violations: [...byKey.values()], unresolved, edges };
}

/** The violations in one domain file's source. */
export function violationsInSource(file: string, source: string): { violations: Violation[]; unresolved: UnresolvedImport[] } {
  const { violations, unresolved } = analyzeDomainSource(file, source);
  return { violations, unresolved };
}

/**
 * The files under src/domain the daemon build compiles, asked of the compiler itself: packages/daemon/tsconfig.json's
 * include, exclude and options (allowJs and the rest), applied to `root`. At this commit that is .ts, .tsx, .mts, .cts and
 * their .d.* forms, and the JavaScript ones too if the tsconfig ever sets allowJs. Review F1 (56902a2a): a scan of `.ts`
 * alone let a new .tsx, .mts or .cts domain file import anything, though tsc compiles all three. Derived from the
 * tsconfig, not listed, so the scan follows the build.
 */
export function compiledDomainFiles(root: string = DAEMON_ROOT): string[] {
  return compiledFilesUnder(DOMAIN_DIR, root);
}

/** The same question for any folder under src (the adapters, for the routes rule). */
export function compiledFilesUnder(dir: string, root: string = DAEMON_ROOT): string[] {
  const read = ts.readConfigFile(path.join(DAEMON_ROOT, "tsconfig.json"), (p) => ts.sys.readFile(p));
  if (read.error || read.config === undefined) throw new Error("cannot read packages/daemon/tsconfig.json");
  const real = ts.parseJsonConfigFileContent(read.config, ts.sys, DAEMON_ROOT);
  const raw = real.raw as { include?: string[]; exclude?: string[]; files?: string[] } | undefined;
  const parsed = ts.parseJsonConfigFileContent({ include: raw?.include, exclude: raw?.exclude, files: raw?.files }, ts.sys, root, real.options);
  return parsed.fileNames.map((f) => path.relative(root, f).split(path.sep).join("/")).filter((f) => f.startsWith(`${dir}/`)).sort();
}

function scriptKind(fileName: string): ts.ScriptKind {
  if (fileName.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (fileName.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.[cm]?js$/.test(fileName)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

/** Every file under src/domain the daemon build compiles, relative to packages/daemon, sorted. */
export function listDomainFiles(daemonRoot: string = DAEMON_ROOT): string[] {
  return compiledDomainFiles(daemonRoot);
}

/**
 * workspaces-pocg.32.6: the one-hop perimeter. A top-level src module (`src/x.ts`) or anything under src/lib is shared code
 * the domain may import; what that module imports, the domain reaches. Threat line: one hop, value imports only; a deeper
 * path, createRequire and new Function are out of scope (local/architecture/hexagonal-boundary.md, "does not cover").
 */
export const isPerimeterPath = (p: string): boolean => /^src\/[^/]+$/.test(p) || p === "src/lib" || p.startsWith("src/lib/");

/** The compiled file a relative import target (relative to packages/daemon, as classifyEdge writes it) names, or null. */
export function resolveCompiledTarget(target: string, compiled: ReadonlySet<string>): string | null {
  const stem = target.replace(/\.(?:[cm]?js|jsx)$/, "");
  const ext = target.slice(stem.length);
  const candidates = ext === ".mjs" ? [`${stem}.mts`]
    : ext === ".cjs" ? [`${stem}.cts`]
      : ext === ".js" || ext === ".jsx" ? [`${stem}.ts`, `${stem}.tsx`, `${stem}.d.ts`, target]
        : [target, `${target}.ts`, `${target}.tsx`, `${target}/index.ts`, `${target}/index.tsx`];
  return candidates.find((c) => compiled.has(c)) ?? null;
}

export interface DomainScan {
  files: string[]; violations: Violation[]; unresolved: (UnresolvedImport & { file: string })[]; statements: number;
  /** The perimeter modules (top-level src, src/lib) some domain file value-imports, resolved to compiled files, sorted. */
  perimeter: string[];
}

export function scanDomain(daemonRoot: string = DAEMON_ROOT): DomainScan {
  const allSrc = compiledFilesUnder("src", daemonRoot);
  const files = allSrc.filter((f) => f.startsWith(`${DOMAIN_DIR}/`));
  const compiled = new Set(allSrc);
  const reachedBy: Map<string, string[]> = new Map();
  const reachesOf = (module: string): string[] => {
    const known = reachedBy.get(module);
    if (known) return known;
    const { edges } = scanImports(module, readFileSync(path.join(daemonRoot, module), "utf8"));
    const infra = [...new Set(edges.filter((e) => e.kind === "value" && !e.specifier.startsWith(".") && isForbiddenInfrastructureSpecifier(e.specifier))
      .map((e) => normaliseBareSpecifier(e.specifier)))].sort();
    reachedBy.set(module, infra);
    return infra;
  };
  const violations: Violation[] = [];
  const unresolved: (UnresolvedImport & { file: string })[] = [];
  const perimeter: Set<string> = new Set();
  let statements = 0;
  for (const file of files) {
    const source = readFileSync(path.join(daemonRoot, file), "utf8");
    const result = analyzeDomainSource(file, source);
    const hops: Map<string, Violation> = new Map();
    for (const edge of result.edges) {
      if (edge.kind !== "value" || !edge.specifier.startsWith(".") || classifyEdge(file, edge.specifier)) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), edge.specifier));
      const module = resolveCompiledTarget(target, compiled);
      if (module === null ? !isPerimeterPath(target) : !isPerimeterPath(module)) continue;
      if (module !== null) perimeter.add(module);
      const reaches = module === null ? [] : reachesOf(module);
      if (module !== null && reaches.length === 0) continue;
      const v = hops.get(target) ?? { file, target, kind: "value" as const, rule: "domain-reaches-infrastructure" as const, lines: [], forms: [], reaches };
      v.lines.push(edge.line);
      if (!v.forms.includes(edge.form)) v.forms.push(edge.form);
      hops.set(target, v);
    }
    violations.push(...result.violations, ...hops.values());
    statements += [...result.violations, ...hops.values()].reduce((n, v) => n + v.lines.length, 0);
    unresolved.push(...result.unresolved.map((u) => ({ ...u, file })));
  }
  violations.sort((a, b) => violationKey(a).localeCompare(violationKey(b)));
  return { files, violations, unresolved, statements, perimeter: [...perimeter].sort() };
}

export const ADAPTERS_DIR = "src/adapters";

export interface AdapterRouteScan { files: string[]; violations: Violation[]; unresolved: (UnresolvedImport & { file: string })[] }

/**
 * The adapter imports the scan cannot read statically that are ALLOWED: a computed import(specifier) or require(specifier) could name a route, so it is a violation unless
 * listed here with the proof that it cannot (verify-qa F1, workspaces-pocg.16: fail closed). Every allowed case is named; today there is none, and the domain's equivalent is the
 * exact `unresolved` list its census pins.
 */
export const ALLOWED_UNRESOLVED_ADAPTER_IMPORTS: readonly { file: string; form: UnresolvedImport["form"]; why: string }[] = [];

/** The adapter imports a census cannot prove are not routes: every unresolved one that is not in ALLOWED_UNRESOLVED_ADAPTER_IMPORTS. */
export function unprovenAdapterImports(scan: AdapterRouteScan): (UnresolvedImport & { file: string })[] {
  return scan.unresolved.filter((u) => !ALLOWED_UNRESOLVED_ADAPTER_IMPORTS.some((a) => a.file === u.file && a.form === u.form));
}

/** workspaces-pocg.16: the adapters (the driven side) import nothing from src/routes. No baseline: there is none to record. */
export function scanAdapterRouteImports(daemonRoot: string = DAEMON_ROOT): AdapterRouteScan {
  const files = compiledFilesUnder(ADAPTERS_DIR, daemonRoot);
  const violations: Violation[] = [];
  const unresolved: (UnresolvedImport & { file: string })[] = [];
  for (const file of files) {
    const { edges, unresolved: computed } = scanImports(file, readFileSync(path.join(daemonRoot, file), "utf8"));
    unresolved.push(...computed.map((u) => ({ ...u, file })));
    const byKey: Map<string, Violation> = new Map();
    for (const edge of edges) {
      if (!edge.specifier.startsWith(".")) continue;
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), edge.specifier));
      if (!isRoutesTarget(target)) continue;
      const v: Violation = { file, target, kind: edge.kind, rule: "adapter-imports-routes", lines: [], forms: [] };
      const existing = byKey.get(violationKey(v)) ?? v;
      existing.lines.push(edge.line);
      if (!existing.forms.includes(edge.form)) existing.forms.push(edge.form);
      byKey.set(violationKey(v), existing);
    }
    violations.push(...byKey.values());
  }
  violations.sort((a, b) => violationKey(a).localeCompare(violationKey(b)));
  return { files, violations, unresolved };
}

// ---- the baseline -------------------------------------------------------------------------------------------------

export type Origin = "upstream" | "fork";
export interface BaselineEntry { file: string; target: string; kind: ImportKind; origin: Origin; lineNo: number }

const BASELINE_LINE = /^(\S+) (\S+) (value|type) (upstream|fork)$/;

/** Parses the baseline; a malformed, duplicate or out-of-order line throws, naming the line. */
export function parseBaseline(text: string): BaselineEntry[] {
  const entries: BaselineEntry[] = [];
  text.split("\n").forEach((raw, i) => {
    const line = raw.trimEnd();
    if (line === "" || line.startsWith("#")) return;
    const m = BASELINE_LINE.exec(line);
    if (!m) throw new Error(`${path.relative(REPO_ROOT, BASELINE_PATH)}:${String(i + 1)}: malformed line (want "<file> <target> <value|type> <upstream|fork>"): ${line}`);
    const entry: BaselineEntry = { file: must(m[1]), target: must(m[2]), kind: m[3] as ImportKind, origin: m[4] as Origin, lineNo: i + 1 };
    const prev = entries[entries.length - 1];
    if (prev && violationKey(prev).localeCompare(violationKey(entry)) >= 0) {
      throw new Error(`${path.relative(REPO_ROOT, BASELINE_PATH)}:${String(i + 1)}: out of order or duplicate (lines are sorted by "<file> <target> <kind>", one per triple): ${line}`);
    }
    entries.push(entry);
  });
  return entries;
}

export const BASELINE_HEADER: string[] = [
  "# FORK-OWNED. OF-223 hexagonal-boundary baseline: the domain's known imports of adapters, src/db and infrastructure modules.",
  "# The rule and the porting procedure: local/architecture/hexagonal-boundary.md. Checked by packages/daemon/test/fork-hexagonal-boundary.test.ts.",
  "# One line per violation: <file under packages/daemon> <target> <value|type> <upstream|fork>, sorted. This file only shrinks,",
  "# except that the sync command adds violations in code ported from upstream (tagged upstream). Never add a line by hand.",
];

export function formatBaseline(entries: readonly Omit<BaselineEntry, "lineNo">[]): string {
  const sorted = [...entries].sort((a, b) => violationKey(a).localeCompare(violationKey(b)));
  return [...BASELINE_HEADER, ...sorted.map((e) => `${e.file} ${e.target} ${e.kind} ${e.origin}`)].join("\n") + "\n";
}

export interface Comparison {
  /** In the tree, not in the baseline: a new violation. */
  added: Violation[];
  /** In the baseline, gone from the tree: the line must go. */
  stale: BaselineEntry[];
  /** Baseline says value; the tree now has only a type import of that target: the line must say type. */
  tightened: BaselineEntry[];
}

export function compareToBaseline(violations: readonly Violation[], baseline: readonly BaselineEntry[]): Comparison {
  const have = new Map(violations.map((v) => [violationKey(v), v]));
  const allowed = new Set(baseline.map(violationKey));
  const added = violations.filter((v) => !allowed.has(violationKey(v)));
  const stale: BaselineEntry[] = [];
  const tightened: BaselineEntry[] = [];
  for (const entry of baseline) {
    if (have.has(violationKey(entry))) continue;
    // Tighten only when the type triple is not recorded already; otherwise the value line simply goes.
    const typeKey = violationKey({ ...entry, kind: "type" });
    if (entry.kind === "value" && have.has(typeKey) && !allowed.has(typeKey)) tightened.push(entry);
    else stale.push(entry);
  }
  return { added, stale, tightened };
}

const RULE_TEXT: Record<BoundaryRule, string> = {
  "domain-imports-adapter": "the domain imports an adapter (src/adapters or src/middleware)",
  "domain-imports-db": "the domain imports src/db",
  "domain-imports-infrastructure": "the domain imports an infrastructure module",
  "domain-reaches-infrastructure": "the domain reaches an infrastructure module through a top-level module or src/lib (move the I/O behind a port, or import a module free of it)",
  "domain-uses-global-fetch": "the domain does HTTP through the global fetch",
  "domain-constructs-http-message": "the domain constructs an HTTP Response or Request (map HTTP responses at the route/middleware edge)",
  "domain-imports-routes": "the domain imports the routes (src/routes): declare the concept in the domain and let the route import it",
  "adapter-imports-routes": "an adapter imports the routes (src/routes)",
};

export function describeComparison(c: Comparison): string {
  const out: string[] = [];
  if (c.added.length > 0) {
    out.push(`${String(c.added.length)} NEW hexagonal-boundary violation(s) (rule: ${RULE_DOC}):`);
    for (const v of c.added) {
      out.push(v.rule === "domain-reaches-infrastructure"
        ? `  packages/daemon/${v.file}:${v.lines.join(",")} imports ${v.target}, ${v.reaches && v.reaches.length > 0 ? `which imports ${v.reaches.join(", ")}` : "which resolves to no compiled file"} - ${RULE_TEXT[v.rule]}`
        : v.target === GLOBAL_FETCH
        ? `  packages/daemon/${v.file}:${v.lines.join(",")} uses the global fetch - ${RULE_TEXT[v.rule]}`
        : v.target === GLOBAL_RESPONSE || v.target === GLOBAL_REQUEST
          ? `  packages/daemon/${v.file}:${v.lines.join(",")} constructs ${v.target.slice("global:".length)} - ${RULE_TEXT[v.rule]}`
          : `  packages/daemon/${v.file}:${v.lines.join(",")} imports ${v.target} (${v.kind}${v.kind === "type" ? "-only" : ""}; ${v.forms.join(", ")}) - ${RULE_TEXT[v.rule]}`);
    }
    out.push(
      "  To fix one you wrote: declare what the domain needs as a port (an interface or type) in src/domain, implement it in",
      "  src/adapters, and wire the adapter in src/startup.ts; a domain service takes the port in its constructor. Do not add",
      "  the line to the baseline.",
      `  If you ported it from upstream and keep it, run \`${SYNC_COMMAND} --upstream <ref>\` (a local commit with upstream's code; the fork`,
      `  base is ${FORK_BASE}): it adds only the violations an upstream copy of the file (that ref's or the merge base's, following`,
      "  renames) also has, marked upstream, and refuses the rest.",
    );
  }
  if (c.stale.length > 0) {
    out.push(`${String(c.stale.length)} STALE baseline line(s) in local/architecture/hexagonal-baseline.txt: the violation is gone, so delete the line (or run \`${SYNC_COMMAND}\`, which prunes them):`);
    for (const e of c.stale) out.push(`  line ${String(e.lineNo)}: ${e.file} ${e.target} ${e.kind} ${e.origin}${e.origin === "upstream" ? " (upstream removed it)" : ""}`);
  }
  if (c.tightened.length > 0) {
    out.push(`${String(c.tightened.length)} baseline line(s) can be TIGHTENED: the import is now type-only, so change "value" to "type" (or run \`${SYNC_COMMAND}\`):`);
    for (const e of c.tightened) out.push(`  line ${String(e.lineNo)}: ${e.file} ${e.target} ${e.kind} ${e.origin}`);
  }
  return out.join("\n");
}

// ---- upstream attribution (sync, when porting upstream code) --------------------------------------------------------

const KIND_RANK: Record<ImportKind, number> = { type: 0, value: 1 };

/**
 * Upstream owns a violation when ANY of the upstream copies of the same file (the upstream ref, and the merge base the
 * fork last took from it) has the same target at the same or a stronger kind (value is stronger than type). The merge
 * base matters before a merge: upstream may since have removed a violation the fork still carries from it. A path no
 * upstream copy has is fork-only, so its violations are the fork's. Reads each upstream blob and scans it with the same
 * parser; no blame, so a reformatted or moved line still matches.
 */
/** The upstream copies of a fork file: each with the path it has upstream, so its relative imports resolve from there. */
export type UpstreamCopies = (file: string) => { path: string; text: string }[];

export function attributeToUpstream(violations: readonly Violation[], ...upstreamSources: UpstreamCopies[]): { upstream: Violation[]; fork: Violation[] } {
  const upstream: Violation[] = [];
  const fork: Violation[] = [];
  const cache: Map<string, Violation[]> = new Map();
  for (const v of violations) {
    if (!cache.has(v.file)) {
      cache.set(v.file, upstreamSources.flatMap((source) => source(v.file).flatMap((copy) => violationsInSource(copy.path, copy.text).violations)));
    }
    const owned = must(cache.get(v.file)).some((u) => u.target === v.target && KIND_RANK[u.kind] >= KIND_RANK[v.kind]);
    (owned ? upstream : fork).push(v);
  }
  return { upstream, fork };
}

/** `git show <ref>:packages/daemon/<file>`, or null when the ref has no such path. */
export function gitUpstreamSource(ref: string, repoRoot: string = REPO_ROOT): (file: string) => string | null {
  return (file) => {
    try {
      return execFileSync("git", ["-C", repoRoot, "show", `${ref}:packages/daemon/${file}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
    } catch {
      return null;
    }
  };
}

/**
 * The renames git detects between two commits under packages/daemon/src (`git diff -M`, the same default similarity a
 * merge uses), as old path -> new path relative to packages/daemon.
 */
export function gitRenames(from: string, to: string, repoRoot: string = REPO_ROOT): Map<string, string> {
  const out = execFileSync("git", ["-C", repoRoot, "diff", "-M", "--name-status", "--diff-filter=R", from, to, "--", "packages/daemon/src"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 });
  const renames: Map<string, string> = new Map();
  for (const line of out.split("\n")) {
    const [status, oldPath, newPath] = line.split("\t");
    if (status?.startsWith("R") && oldPath && newPath) renames.set(oldPath.replace(/^packages\/daemon\//, ""), newPath.replace(/^packages\/daemon\//, ""));
  }
  return renames;
}

/**
 * The upstream copies of a fork file, following renames: the same path, the path the file had at the merge base when the
 * fork renamed it, and the path upstream moved that file to. Measured at eb2fe398: the fork renamed
 * src/domain/claim-service.ts to src/domain/session-reconciler.ts, and a merge of upstream's main puts upstream's
 * claim-service.ts changes into session-reconciler.ts; by path alone they read as the fork's.
 */
export function gitUpstreamSources(sha: string, base: string, repoRoot: string = REPO_ROOT): UpstreamCopies[] {
  const forkRenamedFrom = new Map([...gitRenames(base, "HEAD", repoRoot)].map(([oldPath, newPath]) => [newPath, oldPath]));
  const upstreamRenamedTo = gitRenames(base, sha, repoRoot);
  const atSha = gitUpstreamSource(sha, repoRoot);
  const atBase = gitUpstreamSource(base, repoRoot);
  const paths = (file: string): string[] => {
    const before = forkRenamedFrom.get(file) ?? file;
    return [...new Set([file, before, upstreamRenamedTo.get(before) ?? before])];
  };
  const copies = (read: (file: string) => string | null): UpstreamCopies => (file) =>
    paths(file).flatMap((p) => { const text = read(p); return text === null ? [] : [{ path: p, text }]; });
  return [copies(atSha), copies(atBase)];
}

export interface SyncPlan {
  /** The baseline to write: kept lines, tightened lines and added upstream lines. */
  entries: Omit<BaselineEntry, "lineNo">[];
  pruned: BaselineEntry[];
  tightened: BaselineEntry[];
  added: Violation[];
  /** New violations no upstream copy has: the fork's own; never written. */
  refused: Violation[];
}

/** What `sync` does, as a pure function of the tree's violations, the baseline and the upstream copies (review F5). */
export function planSync(violations: readonly Violation[], baseline: readonly BaselineEntry[], ...upstreamSources: UpstreamCopies[]): SyncPlan {
  const c = compareToBaseline(violations, baseline);
  // A tightened line's type triple is also in `added`; it is written once, through the tightened line.
  const tightenedKeys = new Set(c.tightened.map((e) => violationKey({ ...e, kind: "type" })));
  const { upstream, fork } = attributeToUpstream(c.added.filter((v) => !tightenedKeys.has(violationKey(v))), ...upstreamSources);
  const gone = new Set([...c.stale, ...c.tightened].map(violationKey));
  const entries = [
    ...baseline.filter((e) => !gone.has(violationKey(e))),
    ...c.tightened.map((e) => ({ ...e, kind: "type" as const })),
    ...upstream.map((v) => ({ file: v.file, target: v.target, kind: v.kind, origin: "upstream" as const })),
  ];
  return { entries, pruned: c.stale, tightened: c.tightened, added: upstream, refused: fork };
}

/** The fork's own repository: a remote whose URL names it holds the fork's code, never upstream's (workspaces-3bz). */
export const FORK_REPOSITORY = "jimallen/openrig";
/** The upstream commit the fork was based on (workspaces-3bz): an upstream ref every fork clone has without fetching. */
export const FORK_BASE = "f8f3aff68";

/** Whether a remote URL names the fork (https or ssh form, with or without `.git`). */
export function isForkUrl(url: string): boolean {
  const repo = url.trim().replace(/\/+$/, "").replace(/\.git$/, "").replace(/^[a-z+]+:\/\/[^/]+\//i, "").replace(/^[^@/]+@[^:/]+:/, "");
  return repo.toLowerCase() === FORK_REPOSITORY;
}

/**
 * The upstream ref `sync` and `init` read (workspaces-3bz), as a pure function of the flag and the clone's remotes (name ->
 * URL). In the fork's clones `origin` is the fork, so the old default (`origin/main`) compared the fork with itself: every
 * violation the fork's main already had would be tagged `upstream`. So:
 * - no `--upstream` and `origin` is the fork (or there is no `origin`): refused, naming `--upstream ${FORK_BASE}`;
 * - an explicit ref on a remote whose URL is the fork (`origin/main` here): refused the same way, since it is the fork's code;
 * - any other explicit ref is used as given (it must resolve in this clone; nothing is fetched);
 * - no `--upstream` and `origin` is some other repository: `origin/main`, as before.
 */
export function chooseUpstreamRef(explicit: string | undefined, remotes: Readonly<Record<string, string>>): { ok: true; ref: string } | { ok: false; message: string } {
  const advice = `Name a commit that holds upstream's code and that this clone already has: \`--upstream ${FORK_BASE}\` (the fork base) or a local ref someone gave you. Never fetch upstream for this; the tool fetches nothing.`;
  if (explicit !== undefined) {
    const remote = Object.keys(remotes).find((name) => explicit.startsWith(`${name}/`) || explicit.startsWith(`refs/remotes/${name}/`));
    const remoteUrl = remote === undefined ? undefined : remotes[remote];
    if (remote !== undefined && remoteUrl === undefined) throw new Error(`missing remote URL: ${remote}`);
    if (remote !== undefined && remoteUrl !== undefined && isForkUrl(remoteUrl)) {
      return { ok: false, message: `refusing --upstream ${explicit}: the remote ${remote} is the fork (${remoteUrl}), so it holds the fork's own code, not upstream's. ${advice}` };
    }
    return { ok: true, ref: explicit };
  }
  const origin = remotes["origin"];
  if (origin === undefined) return { ok: false, message: `refusing: no --upstream, and this clone has no origin. ${advice}` };
  if (isForkUrl(origin)) {
    return { ok: false, message: `refusing: no --upstream, and origin is the fork (${origin}), so origin/main is the fork's own code, not upstream's. ${advice}` };
  }
  return { ok: true, ref: "origin/main" };
}

/** This clone's remotes, name -> URL. */
export function gitRemotes(): Record<string, string> {
  let out: string;
  try {
    out = execFileSync("git", ["-C", REPO_ROOT, "config", "--get-regexp", "^remote\\..*\\.url$"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch { return {}; }   // exit 1: no remote at all
  const remotes: Record<string, string> = {};
  for (const line of out.split("\n")) {
    const m = /^remote\.(.+)\.url (.+)$/.exec(line.trim());
    if (m) remotes[must(m[1])] = must(m[2]);
  }
  return remotes;
}

function verifyRef(ref: string): string {
  try {
    return execFileSync("git", ["-C", REPO_ROOT, "rev-parse", "--verify", `${ref}^{commit}`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    throw new Error(`upstream ref ${ref} does not resolve in this clone. Name a commit it already has (the fork base is ${FORK_BASE}); this tool fetches nothing.`);
  }
}

/** The upstream ref's sha and the merge base of HEAD with it; the two are the same commit right after a merge of the ref. */
function upstreamCommits(ref: string): { sha: string; base: string } {
  const sha = verifyRef(ref);
  const base = execFileSync("git", ["-C", REPO_ROOT, "merge-base", "HEAD", sha], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  return { sha, base };
}

function main(argv: string[]): number {
  const [command = "check", ...rest] = argv;
  const flag = (name: string): string | undefined => { const i = rest.indexOf(name); return i >= 0 ? rest[i + 1] : undefined; };
  // workspaces-3bz: the upstream ref is decided before anything is scanned or written.
  let upstreamRef = "";
  if (command === "sync" || command === "init") {
    const chosen = chooseUpstreamRef(flag("--upstream"), gitRemotes());
    if (!chosen.ok) { console.error(chosen.message); return 2; }
    upstreamRef = chosen.ref;
  }
  const scan = scanDomain();
  const baselineText = (() => { try { return readFileSync(BASELINE_PATH, "utf8"); } catch { return null; } })();
  console.log(`scanned ${String(scan.files.length)} domain files; ${String(scan.violations.length)} violations (${String(scan.statements)} statements)`);
  if (scan.unresolved.length > 0) {
    for (const u of scan.unresolved) console.log(`  unresolvable ${u.form} at packages/daemon/${u.file}:${String(u.line)}: ${u.text}`);
  }

  if (command === "check") {
    if (baselineText === null) { console.error(`no baseline at ${BASELINE_PATH}`); return 2; }
    const c = compareToBaseline(scan.violations, parseBaseline(baselineText));
    const message = describeComparison(c);
    if (message) { console.error(message); return 1; }
    console.log("baseline matches the tree");
    return 0;
  }

  if (command === "init") {
    if (baselineText !== null) { console.error(`refusing: ${BASELINE_PATH} exists (init seeds a baseline once; use sync)`); return 2; }
    const ref = upstreamRef;
    const { sha, base } = upstreamCommits(ref);
    const { upstream, fork } = attributeToUpstream(scan.violations, ...gitUpstreamSources(sha, base));
    writeFileSync(BASELINE_PATH, formatBaseline([...upstream.map((v) => ({ ...v, origin: "upstream" as const })), ...fork.map((v) => ({ ...v, origin: "fork" as const }))]));
    console.log(`seeded against ${ref} (${sha}) and the merge base (${base}): ${String(upstream.length)} upstream, ${String(fork.length)} fork`);
    return 0;
  }

  if (command === "sync") {
    if (baselineText === null) { console.error(`no baseline at ${BASELINE_PATH}`); return 2; }
    const ref = upstreamRef;
    const { sha, base } = upstreamCommits(ref);
    const plan = planSync(scan.violations, parseBaseline(baselineText), ...gitUpstreamSources(sha, base));
    console.log(`against ${ref} (${sha}) and the merge base (${base}): pruned ${String(plan.pruned.length)} stale, tightened ${String(plan.tightened.length)}, added ${String(plan.added.length)} upstream`);
    for (const e of plan.pruned) console.log(`  pruned   ${e.file} ${e.target} ${e.kind} ${e.origin}`);
    for (const e of plan.tightened) console.log(`  tightened ${e.file} ${e.target} value -> type`);
    for (const v of plan.added) console.log(`  added    ${v.file} ${v.target} ${v.kind} upstream`);
    if (plan.refused.length > 0) {
      console.error(describeComparison({ added: plan.refused, stale: [], tightened: [] }));
      console.error(`${String(plan.refused.length)} violation(s) above are in no upstream copy of the file (${ref} or the merge base, following renames), so they are the fork's own and were NOT added. Nothing was written: fix them, then run sync again.`);
      return 1;
    }
    writeFileSync(BASELINE_PATH, formatBaseline(plan.entries));
    return 0;
  }

  console.error(`usage: fork-hexagonal-boundary.ts check | sync [--upstream <ref>] | init [--upstream <ref>] (in a fork clone --upstream is required; the fork base is ${FORK_BASE})`);
  return 2;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  process.exitCode = main(process.argv.slice(2));
}
