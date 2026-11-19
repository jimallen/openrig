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

/** `=` or a compound assignment (`+=`, `??=`, ...); a read such as `x ?? y` or `x === y` is not one. */
const isAssignment = (k: ts.SyntaxKind): boolean => k === ts.SyntaxKind.EqualsToken
  || (k >= ts.SyntaxKind.FirstCompoundAssignment && k <= ts.SyntaxKind.LastCompoundAssignment);

/** Nodes an assignment target can sit inside (a destructuring pattern, parentheses, a type assertion) on its way to the assignment. */
const isPatternHop = (n: ts.Node): boolean => ts.isParenthesizedExpression(n) || ts.isArrayLiteralExpression(n) || ts.isObjectLiteralExpression(n)
  || ts.isSpreadElement(n) || ts.isSpreadAssignment(n) || ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)
  || ts.isAsExpression(n) || ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n) || ts.isSatisfiesExpression(n);

/**
 * Every value `name` is given in `scope`, its nested functions included (a closure can assign it too). FAIL CLOSED (verify-sec F1):
 * every occurrence of the name is classified by where it stands. Only two writes give a value: a declaration's initializer, and a
 * plain `name = v`. Any other write (destructuring at any depth, a for..of / for..in binding or target, ++ / --, a compound
 * assignment, a parameter or a binding element of the same name) makes it untraceable (null): such a delete must be listed.
 */
function valuesOf(scope: ts.Node, name: string): ts.Expression[] | null {
  const values: ts.Expression[] = [];
  let unknown = false;
  const look = (c: ts.Node): void => {
    if (unknown) return;
    if (ts.isIdentifier(c) && c.text === name) {
      const p = c.parent;
      if (ts.isVariableDeclaration(p) && p.name === c) {
        const loop = p.parent?.parent;
        if (loop && (ts.isForOfStatement(loop) || ts.isForInStatement(loop)) && loop.initializer === p.parent) unknown = true;
        else if (p.initializer) values.push(p.initializer);
      } else if ((ts.isParameter(p) || ts.isBindingElement(p)) && p.name === c) {
        unknown = true; // a parameter, or destructured from something
      } else if ((ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p))
        && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)) {
        unknown = true;
      } else {
        // Climb out of any pattern the name stands in, then see whether that pattern is the target of an assignment or a loop.
        let top: ts.Node = c;
        while (top.parent && isPatternHop(top.parent) && !(ts.isPropertyAssignment(top.parent) && top.parent.name === top)) top = top.parent;
        const q = top.parent;
        if (q && ts.isBinaryExpression(q) && q.left === top && isAssignment(q.operatorToken.kind)) {
          if (top === c && q.operatorToken.kind === ts.SyntaxKind.EqualsToken) values.push(q.right);
          else unknown = true; // a compound assignment, or a destructuring assignment
        } else if (q && (ts.isForOfStatement(q) || ts.isForInStatement(q)) && q.initializer === top) {
          unknown = true; // for (name of ...) / for ([name] of ...)
        }
      }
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

/**
 * Whether an options argument asks for recursion. FAIL CLOSED (verify-sec F2): options that are not an object literal, or that hold a
 * spread or a computed key anywhere, count as recursive; so does any `recursive` that is not the literal `false`. Every property is
 * read; none returns early.
 */
function recursiveOption(opts: ts.Expression | undefined): "yes" | "no" {
  if (!opts) return "no";
  const o = bare(opts);
  if (!ts.isObjectLiteralExpression(o)) return "yes";
  let yes = false;
  for (const p of o.properties) {
    if (ts.isSpreadAssignment(p) || (p.name && ts.isComputedPropertyName(p.name))) { yes = true; continue; }
    const named = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNoSubstitutionTemplateLiteral(p.name)) ? p.name.text : null;
    if (named !== "recursive") continue;
    if (!(ts.isPropertyAssignment(p) && p.initializer.kind === ts.SyntaxKind.FalseKeyword)) yes = true;
  }
  return yes ? "yes" : "no";
}

/** Options of rm that never make it recursive. Any other option, or one it cannot read, counts as recursive. */
const RM_SINGLE_OPTIONS = new Set(["-f", "-i", "-v", "-d", "-fv", "-vf", "-fi", "-if", "-fd", "-df", "--force", "--verbose", "--interactive", "--dir", "--"]);
/** An rm command word: rm, or a path ending in /rm. */
const RM_WORD = /^(?:.*\/)?rm$/;
const TREE_COMMANDS = /(^|[^\w-])(rimraf|trash|gio)([^\w-]|$)/;

/**
 * How a spawned command deletes, if it does: "tree" (recursive, or not readable), "single" (rm with only non-recursive options, every
 * word a literal), or null (no delete command in it). FAIL CLOSED (verify-sec F2): `rm --recursive`, `/bin/rm -rf`, an rm whose
 * options are computed, and rimraf / trash / gio trash all count as tree deletes.
 */
function shellDelete(call: ts.CallExpression, source: ts.SourceFile): "tree" | "single" | null {
  const text = call.arguments.map((a) => a.getText(source)).join(" ");
  if (TREE_COMMANDS.test(text)) return "tree";
  // The words of the command: string literals in an args array, or a command string split on spaces.
  const words: Array<string | null> = []; // null: a word that is not a literal
  for (const a of call.arguments) {
    const x = bare(a);
    if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) words.push(...x.text.split(/\s+/).filter(Boolean));
    else if (ts.isArrayLiteralExpression(x)) for (const el of x.elements) {
      const y = bare(el as ts.Expression);
      words.push(ts.isStringLiteral(y) || ts.isNoSubstitutionTemplateLiteral(y) ? y.text : null);
    }
    else if (ts.isObjectLiteralExpression(x)) continue; // spawn options
    else words.push(null);
  }
  const at = words.findIndex((w) => w !== null && RM_WORD.test(w));
  if (at < 0) return /(^|[^\w-])rm([^\w-]|$)/.test(text) ? "tree" : null; // an rm it cannot place: counted
  for (const w of words.slice(at + 1)) {
    if (w === null) return "tree"; // a computed word where an option may be
    if (!w.startsWith("-")) break;
    if (!RM_SINGLE_OPTIONS.has(w)) return "tree";
  }
  return "single";
}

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
      } else if (SPAWNS.has(name)) {
        const how = shellDelete(n, source);
        if (how === "tree") add(n, n.arguments[1] ?? n.arguments[0], false); // a shell delete's target is never traced
        else if (how === "single") forcedSingle++;
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(source);
  return { recursive, forcedSingle };
}
