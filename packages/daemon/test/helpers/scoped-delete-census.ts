// workspaces-42t: the classifier behind scoped-delete-census.test.ts. Every recursive delete of a computed path in the sources it is
// given: an fs rm/rmdir (sync, callback or promise form) whose options set `recursive`, rimraf and trash, and a spawn of `rm -r`/`rm -f`
// or `gio trash`. A delete is PROVABLE when its target can only be a directory the same code made with mkdtemp: an identifier, or
// join/resolve of one with literal parts that cannot leave it (no `..`, not absolute), where every value the identifier is ever given
// in its scope is a mkdtemp call, an alias of another such identifier, or null/undefined. Every other one is named by its file, its
// enclosing function and its target text, so an allowlist can hold it with a reason (no line numbers, so a move does not stale it).
// The TypeScript parser only; no type checker.
import ts from "typescript";

export interface RecursiveDelete {
  /** `<file>|<enclosing function>|<target text>`: the allowlist key. */
  key: string;
  line: number;
  callee: string;
  target: string;
  provable: boolean;
}

export interface DeleteCensus { recursive: RecursiveDelete[]; forcedSingle: number }

const FS_DELETES = new Set(["rmSync", "rm", "rmdirSync", "rmdir"]);
const TREE_DELETES = /^(rimraf|rimrafSync|trash|trashSync)$/;
const SPAWNS = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"]);
const MKDTEMP = new Set(["mkdtempSync", "mkdtemp"]);
const JOINS = new Set(["join", "resolve"]);

const calleeName = (call: ts.CallExpression): string => ts.isIdentifier(call.expression) ? call.expression.text
  : ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : "";

const isFunctionLike = (n: ts.Node): n is ts.SignatureDeclaration =>
  ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n)
  || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n);

/** Strips `!`, `as`, parentheses and `await`. */
function bare(e: ts.Expression): ts.Expression {
  for (;;) {
    if (ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isAwaitExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
    else return e;
  }
}

/** The enclosing function's name, as written: `Class.method`, `name` of a function or of the variable or property holding it. */
function enclosingName(node: ts.Node, source: ts.SourceFile): string {
  for (let n: ts.Node | undefined = node.parent; n; n = n.parent) {
    if (!isFunctionLike(n)) continue;
    const own = (n as { name?: ts.Node }).name;
    let name = own && (ts.isIdentifier(own) || ts.isStringLiteral(own) || ts.isPrivateIdentifier(own)) ? own.text : "";
    if (!name && ts.isConstructorDeclaration(n)) name = "constructor";
    if (!name) {
      const p = n.parent;
      if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) name = p.name.text;
      else if (p && (ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) && p.name) name = p.name.getText(source);
      else if (p && ts.isBinaryExpression(p) && p.right === n) name = p.left.getText(source);
      else if (p && ts.isCallExpression(p)) name = `${calleeName(p) || "call"}(callback)`;
    }
    const cls = ts.findAncestor(n.parent, (a): a is ts.ClassDeclaration => ts.isClassDeclaration(a));
    const qualified = (ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n)) && cls?.name ? `${cls.name.text}.${name}` : name;
    return qualified || "<anonymous>";
  }
  return "<module>";
}

/** The nearest scope (function body or the file) whose own statements, not a nested function's, declare `name`. */
function declaringScope(at: ts.Node, name: string): ts.Node | null {
  for (let n: ts.Node | undefined = at.parent; n; n = n.parent) {
    if (!(isFunctionLike(n) || ts.isSourceFile(n))) continue;
    let found = false;
    const look = (c: ts.Node): void => {
      if (found || (c !== n && isFunctionLike(c))) return;
      if (ts.isVariableDeclaration(c) && ts.isIdentifier(c.name) && c.name.text === name) found = true;
      ts.forEachChild(c, look);
    };
    if (isFunctionLike(n) && n.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === name)) return n; // a parameter: anything
    ts.forEachChild(n, look);
    if (found) return n;
  }
  return null;
}

/** Every value `name` is given in `scope`, its nested functions included (a closure can assign it too). Null when it is a parameter. */
function valuesOf(scope: ts.Node, name: string): ts.Expression[] | null {
  if (isFunctionLike(scope) && scope.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === name)) return null;
  const values: ts.Expression[] = [];
  let unknown = false;
  const look = (c: ts.Node): void => {
    if (ts.isVariableDeclaration(c) && ts.isIdentifier(c.name) && c.name.text === name) {
      if (c.initializer) values.push(c.initializer);
    } else if (ts.isBinaryExpression(c) && ts.isIdentifier(c.left) && c.left.text === name) {
      if (c.operatorToken.kind === ts.SyntaxKind.EqualsToken) values.push(c.right); else unknown = true;
    } else if ((ts.isPrefixUnaryExpression(c) || ts.isPostfixUnaryExpression(c)) && ts.isIdentifier(c.operand) && c.operand.text === name) {
      unknown = true;
    } else if (ts.isVariableDeclaration(c) && (ts.isObjectBindingPattern(c.name) || ts.isArrayBindingPattern(c.name))
      && c.name.elements.some((e) => ts.isBindingElement(e) && ts.isIdentifier(e.name) && e.name.text === name)) {
      unknown = true; // destructured from something: not traced
    }
    ts.forEachChild(c, look);
  };
  ts.forEachChild(scope, look);
  return unknown ? null : values;
}

/** Whether `name`, read at `at`, can only ever hold a directory made with mkdtemp (or nothing). */
function madeByMkdtemp(at: ts.Node, name: string, seen: Set<string>): boolean {
  if (seen.has(name)) return false;
  seen.add(name);
  const scope = declaringScope(at, name);
  if (!scope) return false;
  const values = valuesOf(scope, name);
  if (values === null || values.length === 0) return false;
  return values.every((v) => {
    const e = bare(v);
    if (e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined")) return true;
    if (ts.isCallExpression(e) && MKDTEMP.has(calleeName(e))) return true;
    if (ts.isIdentifier(e)) return madeByMkdtemp(e, e.text, seen);
    return false;
  });
}

/** A literal path part that cannot leave the directory it is joined to. */
const staysInside = (e: ts.Expression): boolean => (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e))
  && e.text !== "" && !e.text.startsWith("/") && !e.text.split(/[\\/]/).includes("..");

function provableTarget(target: ts.Expression): boolean {
  const e = bare(target);
  if (ts.isIdentifier(e)) return madeByMkdtemp(e, e.text, new Set());
  if (ts.isCallExpression(e) && JOINS.has(calleeName(e)) && e.arguments.length >= 2) {
    const [base, ...rest] = e.arguments;
    const b = bare(base!);
    return ts.isIdentifier(b) && madeByMkdtemp(b, b.text, new Set()) && rest.every(staysInside);
  }
  return false;
}

/** Whether an options argument asks for recursion (a literal `recursive: false` does not; anything else computed does). */
function recursiveOption(opts: ts.Expression | undefined): "yes" | "no" {
  if (!opts) return "no";
  const o = bare(opts);
  if (!ts.isObjectLiteralExpression(o)) return "yes"; // computed options: cannot be read, so counted
  for (const p of o.properties) {
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === "recursive") return "yes";
    if (ts.isPropertyAssignment(p) && p.name.getText() === "recursive") return p.initializer.kind === ts.SyntaxKind.FalseKeyword ? "no" : "yes";
    if (ts.isSpreadAssignment(p)) return "yes";
  }
  return "no";
}

const SHELL_TREE_DELETE = /(^|[\s"'`[,(])rm\s+-[A-Za-z]*[rRf]|["'`]rm["'`]\s*,?\s*\[\s*["'`]-[A-Za-z]*[rRf]|gio\b[\s\S]{0,8}trash/;

/** The recursive deletes in one source, and how many non-recursive forced deletes (single entries) it has. */
export function scanDeletes(fileName: string, text: string): DeleteCensus {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const recursive: RecursiveDelete[] = [];
  let forcedSingle = 0;
  const add = (call: ts.CallExpression, target: ts.Expression | undefined, provable: boolean): void => {
    const t = target ? target.getText(source).replace(/\s+/g, " ") : "";
    recursive.push({
      key: `${fileName}|${enclosingName(call, source)}|${t}`,
      line: source.getLineAndCharacterOfPosition(call.getStart(source)).line + 1,
      callee: calleeName(call), target: t, provable,
    });
  };
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const name = calleeName(n);
      if (FS_DELETES.has(name) && n.arguments.length >= 1 && !(ts.isPropertyAccessExpression(n.expression) && /^(db|database|client|map|set)$/i.test(n.expression.expression.getText(source)))) {
        if (recursiveOption(n.arguments[1]) === "yes") add(n, n.arguments[0], provableTarget(n.arguments[0]!));
        else if (n.arguments[1]) forcedSingle++;
      } else if (TREE_DELETES.test(name) && n.arguments.length >= 1) {
        add(n, n.arguments[0], provableTarget(n.arguments[0]!));
      } else if (SPAWNS.has(name) && SHELL_TREE_DELETE.test(n.arguments.map((a) => a.getText(source)).join(" "))) {
        add(n, n.arguments[1] ?? n.arguments[0], false); // a shell delete's target is never traced
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  return { recursive, forcedSingle };
}
