// workspaces-7c2: the census that keeps production on the catalog git judgement's port (CatalogRepositoryReads). Threat line (CoS, per
// verify-sec's review): ordinary code that forgets or loses the port is in scope (a missing property, a comment in its place, an
// alias, a spread that does not carry it); deliberate evasion of the census is not. So it reads the syntax tree, never text:
// - every reference to a guarded function or class must be a direct call (or `new`), a declaration, an import or export, or a type;
//   anything else (an alias, a shorthand property, a callback) is a violation, because the call it leads to cannot be checked;
// - every direct call must carry the port at its argument: an object literal property `catalogGitReads` whose value is a port
//   reference, the conditional-spread form that forwards one, or the instantiator's funnel `...catalogJudge()`; a positional
//   argument must itself be a port reference. The object must be written in the call: a variable holding it is a violation
//   (verify-sec, 2nd review: a same-named variable in a nested block was credited to an outer, portless one).
// - a guarded function imported or exported under another name is an alias, so a violation.
// A port reference is NODE_CATALOG_GIT_READS, a variable or parameter named catalogGitReads, or a property access ending in
// .catalogGitReads.
import ts from "typescript";
import { must } from "./must.js";

interface Carry { at: number; shape: "object" | "positional"; construction?: boolean; adapterByName?: boolean }

export const GUARDED: Record<string, Carry> = {
  resolveSkillLoadout: { at: 0, shape: "object" },
  resolveNodeConfig: { at: 0, shape: "object" },
  rigPreflight: { at: 0, shape: "object" },
  preflightValidatedSpec: { at: 1, shape: "object" },
  reconcileSkillLoadout: { at: 0, shape: "object" },   // workspaces-vo33: its git-ignore planner asks git through the port
  catalogGitProblem: { at: 1, shape: "positional" },
  catalogGitDirs: { at: 1, shape: "positional" },
  judgeCatalogGit: { at: 2, shape: "positional" },
  PodRigInstantiator: { at: 0, shape: "object", construction: true, adapterByName: true },
  composePodRigInstantiator: { at: 0, shape: "object", adapterByName: true },
  HostReadinessService: { at: 0, shape: "object", construction: true, adapterByName: true },
};

export interface CensusSite { file: string; line: number; name: string }
export interface CensusViolation extends CensusSite { why: string }
export interface CensusResult { sites: CensusSite[]; violations: CensusViolation[] }

const unwrap = (e: ts.Expression): ts.Expression => {
  let x = e;
  while (ts.isParenthesizedExpression(x) || ts.isAsExpression(x) || ts.isNonNullExpression(x) || ts.isSatisfiesExpression(x)) x = x.expression;
  return x;
};

export function isPortReference(e: ts.Expression): boolean {
  const x = unwrap(e);
  if (ts.isIdentifier(x)) return x.text === "NODE_CATALOG_GIT_READS" || x.text === "catalogGitReads";
  return ts.isPropertyAccessExpression(x) && x.name.text === "catalogGitReads";
}

const propName = (n: ts.PropertyName): string | undefined => (ts.isIdentifier(n) || ts.isStringLiteral(n) ? n.text : undefined);

/** Whether an object literal carries the port, and how: null when it does not. */
export function carriedBy(obj: ts.ObjectLiteralExpression, opts: { funnel: boolean; adapterByName: boolean }): string | null {
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) && propName(p.name) === "catalogGitReads") {
      const v = unwrap(p.initializer);
      if (opts.adapterByName ? ts.isIdentifier(v) && v.text === "NODE_CATALOG_GIT_READS" : isPortReference(v)) return "property";
    }
    if (!opts.adapterByName && ts.isShorthandPropertyAssignment(p) && p.name.text === "catalogGitReads") return "shorthand";
    if (!opts.adapterByName && ts.isSpreadAssignment(p)) {
      const s = unwrap(p.expression);
      // ...(x.catalogGitReads ? { catalogGitReads: x.catalogGitReads } : {})
      if (ts.isConditionalExpression(s) && isPortReference(s.condition)) {
        const t = unwrap(s.whenTrue);
        if (ts.isObjectLiteralExpression(t) && t.properties.some((q) => ts.isPropertyAssignment(q) && propName(q.name) === "catalogGitReads"
          && isPortReference(q.initializer) && unwrap(q.initializer).getText() === unwrap(s.condition).getText())) return "conditional spread";
      }
      // ...this.catalogJudge() / ...podInstantiator.catalogJudge?.()
      if (opts.funnel && ts.isCallExpression(s)) {
        const c = unwrap(s.expression);
        const name = ts.isPropertyAccessExpression(c) ? c.name.text : ts.isIdentifier(c) ? c.text : undefined;
        if (name === "catalogJudge") return "funnel";
      }
    }
  }
  return null;
}

function parentOf(n: ts.Node | undefined): ts.Node | undefined {
  return n && !ts.isSourceFile(n) ? n.parent : undefined;
}

function inTypePosition(n: ts.Node): boolean {
  for (let p = parentOf(n); p; p = parentOf(p)) {
    if (ts.isTypeNode(p) || (ts.isExpressionWithTypeArguments(p) && ts.isHeritageClause(p.parent))) return true;
    if (ts.isStatement(p) || ts.isSourceFile(p)) return false;
  }
  return false;
}

/** A declaration's own name, an import or export specifier, or an object key: not a use of the function. */
function isNameOnly(id: ts.Identifier): boolean {
  const p = id.parent;
  // An import or export under its own name only: `{ f as g }` (either side) is an alias (verify-sec, 2nd review).
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p)) return p.propertyName === undefined;
  if (ts.isImportClause(p) || ts.isNamespaceImport(p)) return true;
  // `const { f } = await import("./m.js")`: a dynamic import under the same name (renamed, `{ f: g }`, it is an alias).
  if (ts.isBindingElement(p) && p.name === id && !p.propertyName && ts.isObjectBindingPattern(p.parent) && ts.isVariableDeclaration(p.parent.parent)) {
    const init = p.parent.parent.initializer && unwrap(p.parent.parent.initializer);
    const imported = init && ts.isAwaitExpression(init) ? unwrap(init.expression) : init;
    return imported !== undefined && ts.isCallExpression(imported) && imported.expression.kind === ts.SyntaxKind.ImportKeyword;
  }
  const declares = ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isMethodDeclaration(p) || ts.isPropertyDeclaration(p)
    || ts.isPropertySignature(p) || ts.isMethodSignature(p) || ts.isPropertyAssignment(p);
  return declares && p.name === id;
}

export function portCensus(files: { name: string; text: string }[]): CensusResult {
  const sites: CensusSite[] = [];
  const violations: CensusViolation[] = [];
  for (const { name: file, text } of files) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const lineOf = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && Object.hasOwn(GUARDED, node.text) && !isNameOnly(node) && !inTypePosition(node)) {
        const spec = must(GUARDED[node.text]);
        const site = { file, line: lineOf(node), name: node.text };
        // the callee: `f(...)`, `x.f(...)`, `new C(...)`
        const callee = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node;
        const call = callee.parent;
        const invoked = ts.isCallExpression(call) || ts.isNewExpression(call);
        const direct = invoked && call.expression === callee && ts.isNewExpression(call) === (spec.construction === true) ? call : undefined;
        if (!direct) {
          violations.push({ ...site, why: "referenced other than by a direct call, so the call it leads to cannot be checked" });
        } else {
          sites.push(site);
          const args = direct.arguments ?? ts.factory.createNodeArray<ts.Expression>();
          const arg = args[spec.at];
          if (!arg) violations.push({ ...site, why: `no argument at position ${String(spec.at)}, where the port goes` });
          else if (spec.shape === "positional") {
            if (!isPortReference(arg)) violations.push({ ...site, why: `argument ${String(spec.at)} is not a port reference (${arg.getText(sf).slice(0, 60)})` });
          } else {
            const lit = unwrap(arg);
            const obj = ts.isObjectLiteralExpression(lit) ? lit : undefined;
            if (!obj) violations.push({ ...site, why: `argument ${String(spec.at)} is not an object literal written in the call` });
            else if (!carriedBy(obj, { funnel: !spec.construction, adapterByName: spec.adapterByName === true }) &&
              !(node.text === "PodRigInstantiator" && file === "daemon/src/adapters/sqlite-running-name-composition.ts" &&
                obj.properties.some((p) => ts.isPropertyAssignment(p) && propName(p.name) === "catalogGitReads" && p.initializer.getText(sf) === "deps.catalogGitReads") &&
                (() => { let p = parentOf(direct); while (p && !ts.isFunctionDeclaration(p)) p = parentOf(p); return p && ts.isFunctionDeclaration(p) && p.name?.text === "composePodRigInstantiator"; })())) {
              violations.push({ ...site, why: spec.adapterByName ? "no catalogGitReads: NODE_CATALOG_GIT_READS property" : "no catalogGitReads property, forwarding spread or catalogJudge() funnel" });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }
  return { sites, violations };
}

/** The instantiator's funnel: catalogJudge()'s returned object must carry this.deps.catalogGitReads. */
export function funnelCarries(text: string): boolean {
  const sf = ts.createSourceFile("rigspec-instantiator.ts", text, ts.ScriptTarget.Latest, true);
  let ok = false;
  const visit = (n: ts.Node): void => {
    if (ts.isMethodDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === "catalogJudge" && n.body) {
      for (const st of n.body.statements) {
        const returned = ts.isReturnStatement(st) && st.expression ? unwrap(st.expression) : undefined;
        if (returned && ts.isObjectLiteralExpression(returned) && ts.isReturnStatement(st) && st.expression) {
          const how = carriedBy(returned, { funnel: false, adapterByName: false });
          if (how && st.expression.getText(sf).includes('this.deps.catalogGitReads')) ok = true;
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return ok;
}

/** workspaces-jda9: one declaration of the port: a property or a parameter whose type is CatalogRepositoryReads, where it is declared
 *  (the nearest named interface, function, class or method) and whether it may be left out (a `?`, or a default value). */
export interface PortDeclaration { file: string; line: number; kind: "property" | "param"; in: string; optional: boolean }

export function portDeclarations(sources: readonly { name: string; text: string }[]): PortDeclaration[] {
  const found: PortDeclaration[] = [];
  const enclosing = (n: ts.Node, sf: ts.SourceFile): string => {
    for (let p = parentOf(n); p; p = parentOf(p)) {
      if (ts.isConstructorDeclaration(p)) continue;                 // a constructor's deps are the class's
      if ((ts.isInterfaceDeclaration(p) || ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) || ts.isMethodDeclaration(p) || ts.isTypeAliasDeclaration(p)) && p.name) return p.name.getText(sf);
    }
    return "(file)";
  };
  for (const { name, text } of sources) {
    if (!/catalogGitReads|CatalogRepositoryReads/.test(text)) continue;
    const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
    const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const visit = (n: ts.Node): void => {
      if (ts.isPropertySignature(n) && n.name.getText(sf) === "catalogGitReads") {
        found.push({ file: name, line: line(n), kind: "property", in: enclosing(n, sf), optional: n.questionToken !== undefined });
      }
      if (ts.isParameter(n) && /^(reads|git|catalogGitReads)$/.test(n.name.getText(sf)) && n.type && n.type.getText(sf).includes('CatalogRepositoryReads')) {
        found.push({ file: name, line: line(n), kind: "param", in: enclosing(n, sf), optional: n.questionToken !== undefined || n.initializer !== undefined });
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return found;
}
