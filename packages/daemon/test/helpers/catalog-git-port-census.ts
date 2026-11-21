// workspaces-7c2: the census that keeps production on the catalog git judgement's port (CatalogGitReads). Threat line (CoS, per
// verify-sec's review): ordinary code that forgets or loses the port is in scope (a missing property, a comment in its place, an
// alias, a spread that does not carry it); deliberate evasion of the census is not. So it reads the syntax tree, never text:
// - every reference to a guarded function or class must be a direct call (or `new`), a declaration, an import or export, or a type;
//   anything else (an alias, a shorthand property, a callback) is a violation, because the call it leads to cannot be checked;
// - every direct call must carry the port at its argument: an object literal property `catalogGitReads` whose value is a port
//   reference, the conditional-spread form that forwards one, or the instantiator's funnel `...catalogJudge()`; a positional
//   argument must itself be a port reference. An identifier argument is read through its object-literal initializer.
// A port reference is NODE_CATALOG_GIT_READS, a variable or parameter named catalogGitReads, or a property access ending in
// .catalogGitReads.
import ts from "typescript";

type Carry = { at: number; shape: "object" | "positional"; construction?: boolean; adapterByName?: boolean };

export const GUARDED: Record<string, Carry> = {
  resolveSkillLoadout: { at: 0, shape: "object" },
  resolveNodeConfig: { at: 0, shape: "object" },
  rigPreflight: { at: 0, shape: "object" },
  preflightValidatedSpec: { at: 1, shape: "object" },
  catalogGitProblem: { at: 4, shape: "positional" },
  catalogGitDirs: { at: 1, shape: "positional" },
  judgeCatalogGit: { at: 3, shape: "positional" },
  PodRigInstantiator: { at: 0, shape: "object", construction: true, adapterByName: true },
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

/** The object literal an argument stands for: itself, or the initializer of the nearest same-named variable in scope. */
function objectOf(arg: ts.Expression, call: ts.Node): ts.ObjectLiteralExpression | undefined {
  const a = unwrap(arg);
  if (ts.isObjectLiteralExpression(a)) return a;
  if (!ts.isIdentifier(a)) return undefined;
  for (let scope: ts.Node | undefined = call.parent; scope; scope = scope.parent) {
    if (!(ts.isFunctionLike(scope) || ts.isSourceFile(scope) || ts.isBlock(scope))) continue;
    let found: ts.ObjectLiteralExpression | undefined;
    const look = (n: ts.Node): void => {
      if (n.pos > call.pos) return;
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.name.text === a.text && n.initializer) {
        const init = unwrap(n.initializer);
        if (ts.isObjectLiteralExpression(init)) found = init;
      }
      if (n !== scope && ts.isFunctionLike(n)) return;
      ts.forEachChild(n, look);
    };
    ts.forEachChild(scope, look);
    if (found) return found;
  }
  return undefined;
}

function inTypePosition(n: ts.Node): boolean {
  for (let p: ts.Node | undefined = n.parent; p; p = p.parent) {
    if (ts.isTypeNode(p) || (ts.isExpressionWithTypeArguments(p) && ts.isHeritageClause(p.parent))) return true;
    if (ts.isStatement(p) || ts.isSourceFile(p)) return false;
  }
  return false;
}

/** A declaration's own name, an import or export specifier, or an object key: not a use of the function. */
function isNameOnly(id: ts.Identifier): boolean {
  const p = id.parent;
  if (ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isImportClause(p) || ts.isNamespaceImport(p)) return true;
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

export function portCensus(files: Array<{ name: string; text: string }>): CensusResult {
  const sites: CensusSite[] = [];
  const violations: CensusViolation[] = [];
  for (const { name: file, text } of files) {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const lineOf = (n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && Object.hasOwn(GUARDED, node.text) && !isNameOnly(node) && !inTypePosition(node)) {
        const spec = GUARDED[node.text]!;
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
          if (!arg) violations.push({ ...site, why: `no argument at position ${spec.at}, where the port goes` });
          else if (spec.shape === "positional") {
            if (!isPortReference(arg)) violations.push({ ...site, why: `argument ${spec.at} is not a port reference (${arg.getText(sf).slice(0, 60)})` });
          } else {
            const obj = objectOf(arg, call);
            if (!obj) violations.push({ ...site, why: `argument ${spec.at} is not an object literal the census can read` });
            else if (!carriedBy(obj, { funnel: !spec.construction, adapterByName: spec.adapterByName === true })) {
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
          if (how && /this\.deps\.catalogGitReads/.test(st.expression.getText(sf))) ok = true;
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return ok;
}
