// workspaces-42t: the classifier behind scoped-delete-census.test.ts. Every recursive delete of a computed path in the sources it is
// given: an fs rm/rmdir (sync, callback or promise form) whose options set `recursive`, rimraf and trash, and a spawn of `rm -r`/`rm -f`
// or `gio trash`. A delete is PROVABLE when its target can only be a directory the same code made with mkdtemp: an identifier, or
// join/resolve of one with literal parts that cannot leave it (no `..`, not absolute), where every value the identifier is ever given
// in its scope is a mkdtemp call, an alias of another such identifier, or null/undefined. Every other one is named by its file, its
// enclosing function and its target text, so an allowlist can hold it with a reason (no line numbers, so a move does not stale it).
// The TypeScript parser only; no type checker.
import { readFileSync } from "node:fs";
import nodePath from "node:path";
import ts from "typescript";
import { must } from "./must.js";

export interface RecursiveDelete {
  /** `<file>|<enclosing function>|<target text>`: the allowlist key. */
  key: string;
  line: number;
  callee: string;
  target: string;
  provable: boolean;
}

export interface DeleteCensus {
  recursive: RecursiveDelete[];
  forcedSingle: number;
  /** eval(...) and Function / new Function(...) occurrences: refused in product sources (CoS ruling 3). */
  dynamicCode: number;
  /** What in this file may replace a trusted provenance function (a module mock, a spy, a write, a module value handed on). */
  tampering: string[];
}

const FS_DELETES = new Set(["rmSync", "rm", "rmdirSync", "rmdir"]);
const TREE_DELETES = /^(rimraf|rimrafSync|trash|trashSync)$/;
const SPAWNS = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"]);
/** Modules whose delete functions the census reads, and the delete modules whose every export is a tree delete. */
const FS_MODULES = /^(node:)?fs(\/promises)?$/;
const CHILD_PROCESS = /^(node:)?child_process$/;
const DELETE_MODULES = /^(rimraf|trash|del)$/;
const CP_FUNCTIONS = new Set([...SPAWNS, "fork"]);
/** Path provenance: a call counts only when it IS Node's function (verify-sec, part 2 second review F1), by `<module>.<name>`. */
const PATH_MODULES = /^(node:)?path(\/posix)?$/;
const MKDTEMP = new Set(["fs.mkdtempSync", "fs.mkdtemp"]);
const JOINS = new Set(["path.join", "path.resolve"]);
const REALPATH = new Set(["fs.realpathSync", "fs.realpath", "path.resolve"]);
const DIRNAME = "path.dirname";
/** Every function name the provenance rules trust, per module: a mock or a write that may replace one is tampering. */
const PROVENANCE_NAMES: Record<"fs" | "path" | "vitest" | "vitest-ns", Set<string>> = {
  fs: new Set(["mkdtempSync", "mkdtemp", "realpathSync", "realpath"]),
  path: new Set(["join", "resolve", "dirname"]),
  vitest: new Set(["hoisted"]), // workspaces-kj5: vi.hoisted is trusted, so a spy or write on it is tampering too
  "vitest-ns": new Set(["vi"]),
};
/** Members that are themselves a module: fs.promises, path.posix. A use of one is a use of a module (workspaces-kj5). */
const NESTED_MODULES = new Set(["promises", "posix", "vi"]);
/** vitest exports that are not vi (CoS ruling, kj5 review 2): every OTHER binding from vitest is treated as vi, since vitest exports
 *  the same object as both `vi` and `vitest` and an alias chase cannot end. An allowlist, so a new export fails closed. */
const VITEST_NOT_VI = new Set(["describe", "it", "test", "expect", "beforeAll", "afterAll", "beforeEach", "afterEach", "suite", "expectTypeOf", "assertType"]);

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

function parentOf(n: ts.Node | undefined): ts.Node | undefined {
  return n && !ts.isSourceFile(n) ? n.parent : undefined;
}

/** The enclosing function's name, as written: `Class.method`, `name` of a function or of the variable or property holding it. */
function enclosingName(node: ts.Node, source: ts.SourceFile): string {
  for (let n = parentOf(node); n; n = parentOf(n)) {
    if (!isFunctionLike(n)) continue;
    const own = (n as { name?: ts.Node }).name;
    let name = own && (ts.isIdentifier(own) || ts.isStringLiteral(own) || ts.isPrivateIdentifier(own)) ? own.text : "";
    if (!name && ts.isConstructorDeclaration(n)) name = "constructor";
    if (!name) {
      const p = parentOf(n);
      if (p && ts.isVariableDeclaration(p) && ts.isIdentifier(p.name)) name = p.name.text;
      else if (p && (ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p))) name = p.name.getText(source);
      else if (p && ts.isBinaryExpression(p) && p.right === n) name = p.left.getText(source);
      else if (p && ts.isCallExpression(p)) name = `${calleeName(p) || "call"}(callback)`;
    }
    const cls = ts.findAncestor(n.parent, (a): a is ts.ClassDeclaration => ts.isClassDeclaration(a));
    const qualified = (ts.isMethodDeclaration(n) || ts.isConstructorDeclaration(n) || ts.isGetAccessorDeclaration(n)) && cls?.name ? `${cls.name.text}.${name}` : name;
    return qualified || "<anonymous>";
  }
  return "<module>";
}

/** Per evaluation: a key in progress (null) is a cycle and proves nothing; a finished key keeps its answer. */
type Memo = Map<string, boolean | null>;

/** Preserve component boundaries and distinguish absent values from literal names. */
const memoKey = (...parts: (string | number | null)[]): string => JSON.stringify(parts);

/** Computes the answer for `key` once per evaluation; a key reached again while in progress (a cycle) is false. */
function memo(seen: Memo, key: string, compute: () => boolean): boolean {
  if (seen.has(key)) return seen.get(key) ?? false;
  seen.set(key, null);
  const answer = compute();
  seen.set(key, answer);
  return answer;
}

/** One source being read, and a reader for the relative modules it imports (a helper that makes the directory may live there). */
interface Ctx { source: ts.SourceFile; abs: string | null; load: (abs: string) => ts.SourceFile | null }

/** Whether a binding (a name or a destructuring pattern, at any depth) declares `name`. */
function bindsName(b: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(b)) return b.text === name;
  return b.elements.some((e) => ts.isBindingElement(e) && bindsName(e.name, name));
}

/** The nearest scope (a function or the file) that declares `name` itself (a variable or a parameter), or null. */
function declaringScope(at: ts.Node, name: string): ts.Node | null {
  for (let n = parentOf(at); n; n = parentOf(n)) {
    if (!(isFunctionLike(n) || ts.isSourceFile(n))) continue;
    if (isFunctionLike(n) && n.parameters.some((p) => bindsName(p.name, name))) return n;
    const state = { found: false };
    const look = (c: ts.Node): void => {
      if (state.found || (c !== n && isFunctionLike(c))) return;
      if (ts.isVariableDeclaration(c) && bindsName(c.name, name)) state.found = true;
      ts.forEachChild(c, look);
    };
    ts.forEachChild(n, look);
    if (state.found) return n;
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
 * How an occurrence (a name, `x.p` or `x[i]`) is used: "read"; "assign" when it is itself the left of a plain `=`, `??=` or `||=`
 * (`value` is the right side); "destructure" when it sits in an object pattern that is directly the left of a plain `=`; or "write"
 * for anything else that changes it (a compound assignment, a deeper or array destructuring, a for..of / for..in target, ++ / --,
 * delete). FAIL CLOSED (verify-sec F1): only the first three are ever traced.
 */
function writeKind(node: ts.Node): { kind: "read" } | { kind: "assign"; value: ts.Expression } | { kind: "destructure"; pattern: ts.ObjectLiteralExpression; value: ts.Expression } | { kind: "write" } {
  const p = parentOf(node);
  if (p && (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p))
    && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)) return { kind: "write" };
  if (p && ts.isDeleteExpression(p)) return { kind: "write" };
  let top: ts.Node = node;
  let topParent = parentOf(top);
  while (topParent && isPatternHop(topParent) && !(ts.isPropertyAssignment(topParent) && topParent.name === top)) { top = topParent; topParent = parentOf(top); }
  const q = topParent;
  if (q && ts.isBinaryExpression(q) && q.left === top && isAssignment(q.operatorToken.kind)) {
    const k = q.operatorToken.kind;
    const plain = k === ts.SyntaxKind.EqualsToken || k === ts.SyntaxKind.QuestionQuestionEqualsToken || k === ts.SyntaxKind.BarBarEqualsToken;
    if (top === node) return plain ? { kind: "assign", value: q.right } : { kind: "write" };
    // one level of object pattern, directly: ({ name } = v) or ({ key: name } = v)
    const holder = parentOf(node);
    if (k === ts.SyntaxKind.EqualsToken && ts.isObjectLiteralExpression(top) && holder && parentOf(holder) === top
      && ((ts.isShorthandPropertyAssignment(holder) && holder.name === node && !holder.objectAssignmentInitializer)
        || (ts.isPropertyAssignment(holder) && holder.initializer === node))) return { kind: "destructure", pattern: top, value: q.right };
    return { kind: "write" };
  }
  if (q && (ts.isForOfStatement(q) || ts.isForInStatement(q)) && q.initializer === top) return { kind: "write" };
  return { kind: "read" };
}

/**
 * Whether function `fn` declares `name` itself (a parameter, or a var / let / const / function in its own body, nested blocks included,
 * nested functions not): then every `name` inside it is its own binding, which cannot write the outer one (lexical scoping).
 */
function shadows(fn: ts.Node, name: string): boolean {
  if (!isFunctionLike(fn)) return false;
  if (fn.parameters.some((p) => bindsName(p.name, name))) return true;
  let found = false;
  const look = (c: ts.Node): void => {
    if (found || (c !== fn && isFunctionLike(c))) return;
    if (ts.isVariableDeclaration(c) && bindsName(c.name, name)) found = true;
    if (ts.isFunctionDeclaration(c) && c.name?.text === name) found = true;
    ts.forEachChild(c, look);
  };
  const body = (fn as ts.FunctionLikeDeclaration).body;
  if (body) look(body);
  return found;
}

/** A value `name` gets: an expression, each element (or each element's `key`) of an iterated expression, or `key` of an object. */
type Given = { expr: ts.Expression } | { iterated: ts.Expression; key?: string } | { from: ts.Expression; key: string };

const simpleKey = (k: string): boolean => /^[A-Za-z_$][\w$]*$/.test(k);

/**
 * Every value `name` is given in `scope`, nested functions included (a closure can assign it too). FAIL CLOSED (verify-sec F1):
 * every occurrence of the name is classified by where it stands, and only these writes give values: a declaration's initializer; a
 * `for (const name of a)` declaration; one level of object destructuring in a declaration (`const { key: name } = x`, also in a
 * for..of head) or directly in an assignment (`({ key: name } = x)`), with no default and no rest; and a plain `name = v` (or `??=`,
 * `||=`). Any other write (deeper or array destructuring, a for..in, a for..of target that is not a declaration, ++ / --, a compound
 * assignment, a parameter) makes it untraceable (null).
 */
function valuesOf(scope: ts.Node, name: string): Given[] | null {
  const values: Given[] = [];
  const state = { unknown: false };
  const look = (c: ts.Node): void => {
    if (state.unknown || (c !== scope && shadows(c, name)) || ts.isTypeNode(c)) return; // its own binding of the name, or a type (names there bind nothing)
    if (ts.isIdentifier(c) && c.text === name) {
      const p = c.parent;
      if (ts.isVariableDeclaration(p) && p.name === c) {
        const pParent = parentOf(p);
        const loop = parentOf(pParent);
        if (loop && ts.isForOfStatement(loop) && loop.initializer === pParent) values.push({ iterated: loop.expression });
        else if (loop && ts.isForInStatement(loop) && loop.initializer === pParent) state.unknown = true;
        else if (p.initializer) values.push({ expr: p.initializer });
      } else if (ts.isBindingElement(p) && p.name === c) {
        const pattern = parentOf(p); const decl = parentOf(pattern);
        const key = p.propertyName ? p.propertyName.getText() : name;
        const loop = parentOf(parentOf(decl));
        if (!pattern || !ts.isObjectBindingPattern(pattern) || !decl || !ts.isVariableDeclaration(decl)  /* a binding pattern under a declaration is always its name */
          || p.dotDotDotToken || p.initializer || !simpleKey(key)) state.unknown = true; // nested, array, rest, default or a parameter
        else if (loop && ts.isForOfStatement(loop) && loop.initializer === parentOf(decl)) values.push({ iterated: loop.expression, key });
        else if (loop && ts.isForInStatement(loop)) state.unknown = true;
        else if (decl.initializer) values.push({ from: decl.initializer, key });
        else state.unknown = true;
      } else if (ts.isParameter(p) && p.name === c) {
        state.unknown = true;
      } else {
        const w = writeKind(c);
        if (w.kind === "assign") values.push({ expr: w.value });
        else if (w.kind === "destructure") {
          const holder = c.parent as ts.ShorthandPropertyAssignment | ts.PropertyAssignment;
          const key = ts.isShorthandPropertyAssignment(holder) ? name : holder.name.getText();
          if (simpleKey(key)) values.push({ from: w.value, key }); else state.unknown = true;
        } else if (w.kind === "write") state.unknown = true;
      }
    }
    ts.forEachChild(c, look);
  };
  ts.forEachChild(scope, look);
  return state.unknown ? null : values;
}

/**
 * Whether object `name` (read at `at`) is only ever read: every occurrence other than its declarations is a property read `name.p` that
 * is not itself written, not called, and not the object handed on. FAIL CLOSED: anything else (`name.p = v`, `f(name)`, `name.m()`,
 * `name[k]`, a spread) could change a property after it was made.
 */
function objectOnlyRead(at: ts.Node, name: string): boolean {
  const scope = declaringScope(at, name);
  if (!scope) return false;
  let ok = true;
  const look = (c: ts.Node): void => {
    if (!ok || (c !== scope && shadows(c, name)) || ts.isTypeNode(c)) return; // its own binding of the name, or a type (names there bind nothing)
    if (ts.isIdentifier(c) && c.text === name) {
      const p = c.parent;
      if ((ts.isVariableDeclaration(p) || ts.isBindingElement(p) || ts.isParameter(p)) && p.name === c) { /* a declaration: valuesOf rules */ }
      else if (ts.isShorthandPropertyAssignment(p) && writeKind(c).kind !== "read") { /* an assignment to the name: valuesOf rules */ }
      else if (writeKind(c).kind !== "read") { /* the name itself assigned: valuesOf rules */ }
      else if (ts.isPropertyAccessExpression(p) && p.expression === c) {
        if (writeKind(p).kind !== "read") ok = false; // name.p written
        else if (ts.isCallExpression(p.parent) && p.parent.expression === p) ok = false; // name.m(): may change it
      } else if (ts.isTypeQueryNode(p) || (ts.isPropertyAssignment(p) && p.name === c) || (ts.isPropertyAccessExpression(p) && p.name === c)) { /* not this name */ }
      else ok = false; // handed on, indexed, spread, ...
    }
    ts.forEachChild(c, look);
  };
  ts.forEachChild(scope, look);
  return ok;
}

const ELEMENT_CALLBACKS = new Set(["forEach", "map", "filter", "some", "every", "find"]);
const ARRAY_READS = new Set(["length", "slice", "includes", "indexOf", "forEach", "map", "filter", "some", "every", "pop", "shift", "at", "join", "find"]);

/** Whether array `name` (read at `at`) only ever holds made directories: it starts as [] (or made elements), every push is made, and it is
 *  used for nothing else (no reassignment, no index write, no unshift or inserting splice, never handed to a function). */
function arrayElementsMade(at: ts.Node, name: string, ctx: Ctx, seen: Memo, prop: string | null = null): boolean {
  const key = memoKey("array", ctx.abs, name, at.pos, prop);
  const element = (e: ts.Expression): boolean => prop === null ? madeValue(e, ctx, seen) : propertyMade(e, prop, ctx, seen);
  return memo(seen, key, () => {
    const scope = declaringScope(at, name);
    if (!scope) return false;
    const state = { ok: true, declared: false };
    const look = (c: ts.Node): void => {
      if (!state.ok || (c !== scope && shadows(c, name)) || ts.isTypeNode(c)) return; // its own binding of the name, or a type (names there bind nothing)
      if (ts.isIdentifier(c) && c.text === name) {
        const p = c.parent;
        if (ts.isVariableDeclaration(p) && p.name === c) {
          state.declared = true;
          const init = p.initializer ? bare(p.initializer) : undefined;
          const derived = init && !ts.isArrayLiteralExpression(init) ? arraySource(init) : null; // b.filter(...), b.slice(), [...b]
          if (derived) { if (derived.text === name || !arrayElementsMade(derived, derived.text, ctx, seen, prop)) state.ok = false; }
          else if (!init || !ts.isArrayLiteralExpression(init) || !init.elements.every((e) => !ts.isSpreadElement(e) && element(e))) state.ok = false;
        } else if (ts.isPropertyAccessExpression(p) && p.expression === c) {
          const method = p.name.text; const call = p.parent;
          if (method === "push" && ts.isCallExpression(call) && call.expression === p) {
            if (!call.arguments.every((a) => !ts.isSpreadElement(a) && element(a))) state.ok = false;
          } else if (method === "splice" && ts.isCallExpression(call) && call.expression === p) {
            if (call.arguments.length > 2) state.ok = false;
          } else if (method === "length" && ts.isBinaryExpression(call) && call.left === p) {
            if (!(call.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isNumericLiteral(call.right) && call.right.text === "0")) state.ok = false; // a.length = 0 only empties it
          } else if (!ARRAY_READS.has(method)) state.ok = false;
          else if (writeKind(p).kind !== "read") state.ok = false; // any other member write is not traced
        } else if (ts.isForOfStatement(p) && p.expression === c) { /* iterated */ }
        else if (ts.isSpreadElement(p) && ts.isArrayLiteralExpression(p.parent)) { /* copied: [...a] */ }
        else if (ts.isElementAccessExpression(p) && p.expression === c && writeKind(p).kind === "read") { /* read a[i] */ }
        else if ((ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) || ts.isIfStatement(p)) { /* truthiness */ }
        else if (ts.isTypeQueryNode(p) || ts.isPropertyAssignment(p) && p.name === c) { /* not a use */ }
        else if (ts.isCallExpression(p) && ts.isIdentifier(p.expression) && p.expression.text === "expect" && p.arguments[0] === c) { /* read by an assertion */ }
        else state.ok = false;
      }
      ts.forEachChild(c, look);
    };
    ts.forEachChild(scope, look);
    return state.ok && state.declared;
  });
}

/** The array a loop or a pop/shift reads from: `a`, `a.splice(...)`, `a.slice(...)`, `[...a]`; null for anything else. */
function arraySource(e: ts.Expression): ts.Identifier | null {
  const x = bare(e);
  if (ts.isIdentifier(x)) return x;
  if (ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression) && ["splice", "slice", "reverse", "filter"].includes(x.expression.name.text)) return arraySource(x.expression.expression);
  if (ts.isArrayLiteralExpression(x) && x.elements.length === 1) {
    const first = must(x.elements[0]);
    if (ts.isSpreadElement(first)) return arraySource(first.expression);
  }
  return null;
}

/** Whether identifier `name`, read at `at`, can only ever hold a made directory (or nothing). */
function identifierMade(at: ts.Node, name: string, ctx: Ctx, seen: Memo): boolean {
  const key = memoKey("id", ctx.abs, name, declaringScope(at, name)?.pos ?? null);
  return memo(seen, key, () => {
    const scope = declaringScope(at, name);
    if (scope && isFunctionLike(scope)) {
      // The element parameter of a callback over a made array: a.forEach((d) => ...), a.filter((d) => ...), ...
      const first = scope.parameters[0];
      const call = parentOf(scope);
      if (first && ts.isIdentifier(first.name) && first.name.text === name && call && ts.isCallExpression(call) && call.arguments[0] === scope
        && ts.isPropertyAccessExpression(call.expression) && ELEMENT_CALLBACKS.has(call.expression.name.text)) {
        const src = arraySource(call.expression.expression);
        return src !== null && arrayElementsMade(src, src.text, ctx, seen);
      }
    }
    if (scope) {
      const values = valuesOf(scope, name);
      if (values === null || values.length === 0) return false;
      return values.every((g) => {
        if ("expr" in g) {
          // Its own earlier value adds nothing new (`x = x`, `x = x ?? made()`): by induction only the other values count.
          const x = bare(g.expr);
          if (ts.isIdentifier(x) && x.text === name) return true;
          if (ts.isBinaryExpression(x) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(x.operatorToken.kind)
            && ts.isIdentifier(bare(x.left)) && (bare(x.left) as ts.Identifier).text === name) return madeValue(x.right, ctx, seen);
          return madeValue(g.expr, ctx, seen);
        }
        if ("from" in g) return propertyMade(g.from, g.key, ctx, seen);
        const it = bare(g.iterated);
        if (ts.isArrayLiteralExpression(it)) {
          // for (const d of [a, b, ...c]): each element made, each spread a made array
          return it.elements.every((el) => {
            if (ts.isSpreadElement(el)) { const src = arraySource(el.expression); return src !== null && arrayElementsMade(src, src.text, ctx, seen, g.key ?? null); }
            return g.key ? propertyMade(el, g.key, ctx, seen) : madeValue(el, ctx, seen);
          });
        }
        const src = arraySource(g.iterated);
        return src !== null && arrayElementsMade(src, src.text, ctx, seen, g.key ?? null);
      });
    }
    return false;
  });
}

/**
 * The function a declaration name binds, when nothing can rebind it: `function f() {...}` never assigned, or `const f = () => ...` /
 * `const f = function ...`. Null for any other declaration (verify-sec, part 2 second review: a helper is the one its call resolves to).
 */
const declaredFunctions: WeakMap<ts.Identifier, ts.FunctionLikeDeclaration | null> = new WeakMap();
function functionOfDeclaration(id: ts.Identifier): ts.FunctionLikeDeclaration | null {
  if (!declaredFunctions.has(id)) declaredFunctions.set(id, functionOfDeclarationUncached(id));
  return declaredFunctions.get(id) ?? null;
}
function functionOfDeclarationUncached(id: ts.Identifier): ts.FunctionLikeDeclaration | null {
  const p = id.parent;
  if (ts.isFunctionDeclaration(p) && p.name === id && p.body) {
    const values = valuesOf(declarationScope(id).scope, id.text);
    return values !== null && values.length === 0 ? p : null; // `f = other` would rebind it
  }
  if (ts.isVariableDeclaration(p) && p.name === id && p.initializer && (p.parent.flags & ts.NodeFlags.Const) !== 0) {
    const f = bare(p.initializer);
    if (ts.isArrowFunction(f) || ts.isFunctionExpression(f)) return f;
  }
  return null;
}

/**
 * The function a call of `callee` runs: the declaration the name resolves to in this file, or, for a named import from a relative module,
 * that module's one top-level declaration of the imported name. Null when the name resolves to anything else, or ambiguously.
 */
function resolveFunction(callee: ts.Identifier, ctx: Ctx): { fn: ts.FunctionLikeDeclaration; ctx: Ctx } | null {
  const d = bindingsOf(ctx.source).resolve(callee);
  if (d === null || d === "global") return null;
  const own = functionOfDeclaration(d);
  if (own) return { fn: own, ctx };
  const spec = d.parent;
  if (!ctx.abs || !ts.isImportSpecifier(spec) || spec.isTypeOnly) return null;
  const st = spec.parent.parent.parent;
  if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !st.moduleSpecifier.text.startsWith(".")) return null;
  const imported = (spec.propertyName ?? spec.name).text;
  const abs = nodePath.resolve(nodePath.dirname(ctx.abs), st.moduleSpecifier.text);
  for (const cand of [abs.replace(/\.js$/, ".ts"), abs.replace(/\.js$/, ".tsx"), abs.replace(/\.mjs$/, ".mts"), abs, `${abs}.ts`]) {
    const source = ctx.load(cand);
    if (!source) continue;
    const top = bindingsOf(source).declarations(imported).filter((x) => x.scope === source);
    const fn = top.length === 1 ? functionOfDeclaration(must(top[0]).id) : null;
    return fn ? { fn, ctx: { source, abs: cand, load: ctx.load } } : null;
  }
  return null;
}

/** Every value a function returns (its return statements, not a nested function's; or an arrow's expression body). */
function returnsOf(fn: ts.FunctionLikeDeclaration): ts.Expression[] | null {
  if (!fn.body) return null;
  if (!ts.isBlock(fn.body)) return [fn.body];
  const out: ts.Expression[] = [];
  const state = { bareReturn: false };
  const look = (c: ts.Node): void => {
    if (c !== fn && isFunctionLike(c)) return;
    if (ts.isReturnStatement(c)) { if (c.expression) out.push(c.expression); else state.bareReturn = true; }
    ts.forEachChild(c, look);
  };
  ts.forEachChild(fn.body, look);
  return state.bareReturn || out.length === 0 ? null : out;
}

/** Whether every value `callee(...)` returns is a made directory, or (with `prop`) an object whose `prop` is one. */
function helperMade(callee: ts.Identifier, prop: string | null, ctx: Ctx, seen: Memo): boolean {
  const r = resolveFunction(callee, ctx);
  if (!r) return false;
  const key = memoKey("fn", r.ctx.abs, r.fn.pos, prop);
  return memo(seen, key, () => {
    const returns = returnsOf(r.fn);
    if (!returns) return false;
    return returns.every((ret) => prop === null ? madeValue(ret, r.ctx, seen) : propertyMade(ret, prop, r.ctx, seen));
  });
}

/** Whether the object `e` evaluates to has `prop` holding a made directory. */
function propertyMade(e: ts.Expression, prop: string, ctx: Ctx, seen: Memo): boolean {
  const x = bare(e);
  if (ts.isObjectLiteralExpression(x)) {
    // FAIL CLOSED (verify-sec, part 2 #2): a computed key may name `prop` too, after the traced one
    if (x.properties.some((p) => p.name !== undefined && ts.isComputedPropertyName(p.name))) return false;
    let last: ts.ObjectLiteralElementLike | undefined;
    for (const p of x.properties) {
      if (ts.isSpreadAssignment(p)) last = p;
      else if (p.name.getText(ctx.source) === prop) last = p;
    }
    if (!last || ts.isSpreadAssignment(last)) return false;
    if (ts.isPropertyAssignment(last)) return madeValue(last.initializer, ctx, seen);
    if (ts.isShorthandPropertyAssignment(last)) return identifierMade(last.name, last.name.text, ctx, seen);
    return false;
  }
  if (ts.isCallExpression(x) && ts.isIdentifier(x.expression)) return helperMade(x.expression, prop, ctx, seen);
  if (ts.isIdentifier(x)) {
    if (!objectOnlyRead(x, x.text)) return false; // a property written after the object was made: not traced
    const scope = declaringScope(x, x.text);
    const values = scope ? valuesOf(scope, x.text) : null;
    return !!values && values.length > 0 && values.every((g) => "expr" in g && propertyMade(g.expr, prop, ctx, seen));
  }
  return false;
}

/** Whether `this.<prop>` in the class around `at` only ever holds a made directory: its initializer and every `this.<prop> =`. */
function classFieldMade(at: ts.Node, prop: string, ctx: Ctx, seen: Memo): boolean {
  const cls = ts.findAncestor(at, (a): a is ts.ClassLikeDeclaration => ts.isClassDeclaration(a) || ts.isClassExpression(a));
  if (!cls) return false;
  const key = memoKey("field", ctx.abs, cls.pos, prop);
  return memo(seen, key, () => {
    const values: ts.Expression[] = [];
    let ok = true;
    for (const m of cls.members) {
      if (m.name !== undefined && ts.isComputedPropertyName(m.name)) ok = false; // FAIL CLOSED (verify-sec, part 2 #2): it may declare `prop`
      if (ts.isPropertyDeclaration(m) && m.name.getText(ctx.source) === prop && m.initializer) values.push(m.initializer);
      if (ts.isConstructorDeclaration(m) && m.parameters.some((p) => ts.isIdentifier(p.name) && p.name.text === prop && p.modifiers?.length)) ok = false;
    }
    // FAIL CLOSED: every write to a `.prop` anywhere in the file is read; only a plain `this.prop = v` inside this class gives a value.
    const look = (c: ts.Node): void => {
      if (ts.isPropertyAccessExpression(c) && c.name.text === prop) {
        const w = writeKind(c);
        const own = c.expression.kind === ts.SyntaxKind.ThisKeyword && ts.findAncestor(c, (a) => a === cls) !== undefined;
        if (w.kind === "assign" && own) values.push(w.value);
        else if (w.kind !== "read") ok = false;
      }
      // FAIL CLOSED (verify-sec, part 2 #2): an element write (this["dir"] = v, o[k] = v) anywhere in the file may be this field,
      // unless its key is a literal naming another property (a literal names exactly one)
      if (ts.isElementAccessExpression(c) && writeKind(c).kind !== "read") {
        const k = c.argumentExpression;
        if (!((ts.isStringLiteralLike(k) || ts.isNumericLiteral(k)) && k.text !== prop)) ok = false;
      }
      ts.forEachChild(c, look);
    };
    look(ctx.source);
    return ok && values.length > 0 && values.every((v) => madeValue(v, ctx, seen));
  });
}

// ---- Call identity (verify-sec, part 2 second review F1): a provenance call counts only when it resolves to Node's own function.

/** "vitest" is vitest's `vi` object; "vitest-ns" is the vitest module itself, whose `vi` member is that object (kj5 review 1). */
type ProvenanceModule = "fs" | "path" | "vitest" | "vitest-ns";
const provenanceModule = (spec: string): ProvenanceModule | null =>
  FS_MODULES.test(spec) ? "fs" : PATH_MODULES.test(spec) ? "path" : spec === "vitest" ? "vitest" : null;

/** A binding of a module the provenance rules read: the module itself (a namespace, default or `promises` / `posix` object) or one function. */
type Binding = { kind: "module"; mod: ProvenanceModule } | { kind: "fn"; mod: ProvenanceModule; name: string };

interface FileBindings {
  /** Declaration name -> the binding it makes. Only imports and `const` declarations of require / import(...) are bindings. */
  bindings: Map<ts.Identifier, Binding>;
  resolve: (ref: ts.Identifier) => ts.Identifier | "global" | null;
  /** Every declaration of `name` in the file, with its scope. */
  declarations: (name: string) => { id: ts.Identifier; scope: ts.Node; block: ts.Node | null }[];
}

/** Nodes that start a scope for the declarations the resolver tracks (function scope; block scope is checked separately). */
const isScopeNode = (n: ts.Node): boolean => isFunctionLike(n) || ts.isSourceFile(n) || ts.isClassExpression(n);

/** Whether `id` is the name a declaration binds (any kind that makes a value binding). */
function isDeclarationName(id: ts.Identifier): boolean {
  const p = id.parent;
  return (ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p) || ts.isFunctionDeclaration(p) || ts.isFunctionExpression(p)
    || ts.isClassDeclaration(p) || ts.isClassExpression(p) || ts.isEnumDeclaration(p) || ts.isModuleDeclaration(p) || ts.isImportClause(p)
    || ts.isNamespaceImport(p) || ts.isImportSpecifier(p) || ts.isImportEqualsDeclaration(p)) && (p as { name?: ts.Node }).name === id;
}

/** The scope a declaration name binds in, and the block it is confined to (null: the whole scope). */
function declarationScope(id: ts.Identifier): { scope: ts.Node; block: ts.Node | null } {
  const p = id.parent;
  if (ts.isFunctionExpression(p) || ts.isClassExpression(p)) return { scope: p, block: null }; // its own name, seen inside it only
  let decl: ts.Node = p;
  while (ts.isBindingElement(decl) || ts.isObjectBindingPattern(decl) || ts.isArrayBindingPattern(decl)) decl = decl.parent;
  if (ts.isParameter(decl)) return { scope: decl.parent, block: null };
  const scope = ts.findAncestor(ts.isFunctionDeclaration(p) || ts.isClassDeclaration(p) ? p.parent : decl, isScopeNode) ?? id.getSourceFile();
  const list = ts.isVariableDeclaration(decl) ? decl.parent : undefined;
  const blockScoped = Boolean(list && ts.isVariableDeclarationList(list) && (list.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const)) !== 0)
    || ts.isClassDeclaration(p) || ts.isFunctionDeclaration(p) || (ts.isVariableDeclaration(decl) && ts.isCatchClause(decl.parent));
  if (!blockScoped) return { scope, block: null };
  const block = ts.findAncestor(decl.parent, (a) => ts.isBlock(a) || ts.isCaseBlock(a) || ts.isForStatement(a) || ts.isForOfStatement(a)
    || ts.isForInStatement(a) || ts.isCatchClause(a) || isScopeNode(a)) ?? null;
  return { scope, block: block === scope ? null : block };
}

/** Whether `callee` is `process.getBuiltinModule` (with `process` global when `resolve` is given). */
function isGetBuiltinModule(callee: ts.Expression, resolve?: FileBindings["resolve"]): boolean {
  return ts.isPropertyAccessExpression(callee)
    && ts.isIdentifier(callee.expression)
    && callee.expression.text === "process"
    && (!resolve || resolve(callee.expression) === "global")
    && callee.name.text === "getBuiltinModule";
}

/** Whether `callee` is `module.require` (with `module` global when `resolve` is given). */
function isModuleRequire(callee: ts.Expression, resolve?: FileBindings["resolve"]): boolean {
  return ts.isPropertyAccessExpression(callee)
    && ts.isIdentifier(callee.expression)
    && callee.expression.text === "module"
    && (!resolve || resolve(callee.expression) === "global")
    && callee.name.text === "require";
}

/** The module a `require("m")` (require not redeclared), `process.getBuiltinModule("m")`, `module.require("m")`, or `import("m")` call loads, awaited or not; null for anything else. */
function requiredModule(e: ts.Expression, resolve: FileBindings["resolve"]): string | null {
  const x = bare(e);
  if (!ts.isCallExpression(x) || x.arguments.length !== 1) return null;
  const arg0 = must(x.arguments[0]);
  if (!ts.isStringLiteral(arg0)) return null;
  const viaRequire = ts.isIdentifier(x.expression) && x.expression.text === "require" && resolve(x.expression) === "global";
  return viaRequire || isGetBuiltinModule(x.expression, resolve) || isModuleRequire(x.expression, resolve) || x.expression.kind === ts.SyntaxKind.ImportKeyword ? arg0.text : null;
}

/** The module `e` evaluates to, when it is a binding of one (or `<fs>.promises`, `<path>.posix`, `require("m")`); null otherwise. */
function moduleValue(e: ts.Expression, fb: FileBindings): ProvenanceModule | null {
  const x = bare(e);
  if (ts.isIdentifier(x)) {
    const d = fb.resolve(x);
    const b = d && d !== "global" ? fb.bindings.get(d) : undefined;
    return b?.kind === "module" ? b.mod : null;
  }
  if (ts.isPropertyAccessExpression(x)) {
    const inner = moduleValue(x.expression, fb);
    return inner === "fs" && x.name.text === "promises" ? "fs" : inner === "path" && x.name.text === "posix" ? "path"
      : inner === "vitest-ns" && !VITEST_NOT_VI.has(x.name.text) ? "vitest" : null;
  }
  // vitest["vi"], or vitest[k] (fail closed: it may be vi)
  if (ts.isElementAccessExpression(x)) {
    const k = x.argumentExpression;
    return moduleValue(x.expression, fb) === "vitest-ns" && !(ts.isStringLiteralLike(k) && VITEST_NOT_VI.has(k.text)) ? "vitest" : null;
  }
  const spec = requiredModule(x, fb.resolve);
  const mod = spec === null ? null : provenanceModule(spec);
  return mod === "vitest" ? "vitest-ns" : mod; // import("vitest") is the module, not vi
}

/**
 * The names a vi.mock / vi.doMock factory may replace in the module it mocks, or "*" when it cannot tell. Read: a function whose every
 * return is an object literal of plain-named properties, spreading only the original module (the factory's first parameter called, or a
 * const holding that call that is only ever read), with `default` read the same way one level down. Anything else is "*".
 */
function mockOverrides(factory: ts.Expression | undefined, spec: string, fb: FileBindings): Set<string> | "*" {
  const f = factory ? bare(factory) : undefined;
  if (!f || !(ts.isArrowFunction(f) || ts.isFunctionExpression(f))) return "*";
  const original = f.parameters[0] && ts.isIdentifier(f.parameters[0].name) ? f.parameters[0].name.text : null;
  /** The original module: the factory's first parameter called, or vi.importActual of the same module (vi from vitest). */
  const isOriginalCall = (x: ts.Expression): boolean => {
    const c = bare(x);
    if (!ts.isCallExpression(c)) return false;
    if (original !== null && ts.isIdentifier(c.expression) && c.expression.text === original) return c.arguments.length === 0;
    const arg = c.arguments[0] ? bare(c.arguments[0]) : undefined;
    return ts.isPropertyAccessExpression(c.expression) && c.expression.name.text === "importActual" && moduleValue(c.expression.expression, fb) === "vitest"
      && c.arguments.length === 1 && !!arg && ts.isStringLiteralLike(arg) && arg.text === spec;
  };
  /** A const in the factory holding the original module, used only by member reads and calls, as a spread, or as `x.default`. */
  const originalHolder = (id: ts.Identifier): boolean => {
    const decl = findConst(f, id.text);
    if (!decl || !decl.initializer || !isOriginalCall(decl.initializer)) return false;
    let ok = true;
    const look = (c: ts.Node): void => {
      if (!ok) return;
      if (ts.isIdentifier(c) && c.text === id.text && c !== decl.name) {
        const p = c.parent;
        const read = ts.isPropertyAccessExpression(p) && p.expression === c && writeKind(p).kind === "read";
        if (!(read || ts.isSpreadAssignment(p) || ts.isSpreadElement(p) || ts.isTypeQueryNode(p) || ts.isQualifiedName(p))) ok = false;
      }
      ts.forEachChild(c, look);
    };
    look(f.body);
    return ok;
  };
  const spreadOk = (x: ts.Expression, defaultLevel: boolean): boolean => {
    const s = bare(x);
    // one level down, `default` may spread the original's default or the original itself (a builtin's default holds the same functions)
    if (defaultLevel && ts.isPropertyAccessExpression(s) && s.name.text === "default") return spreadOk(s.expression, false);
    return isOriginalCall(s) || (ts.isIdentifier(s) && originalHolder(s));
  };
  const names: Set<string> = new Set();
  const read = (o: ts.Expression, defaultLevel: boolean): boolean => {
    const x = bare(o);
    if (!ts.isObjectLiteralExpression(x)) return false;
    for (const p of x.properties) {
      if (ts.isSpreadAssignment(p)) { if (!spreadOk(p.expression, defaultLevel)) return false; continue; }
      const n = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) ? p.name.text : null;
      if (n === null) return false; // computed
      if (n === "default" && !defaultLevel) { if (!(ts.isPropertyAssignment(p) && read(p.initializer, true))) return false; continue; }
      names.add(n);
    }
    return true;
  };
  const returns = returnsOf(f);
  return returns && returns.every((r) => read(r, false)) ? names : "*";
}

/** The `const name = ...` declared in `fn` itself (nested functions aside), or null. */
function findConst(fn: ts.Node, name: string): ts.VariableDeclaration | null {
  let found: ts.VariableDeclaration | null = null;
  const look = (c: ts.Node): void => {
    if (found || (c !== fn && isFunctionLike(c))) return;
    if (ts.isVariableDeclaration(c) && ts.isIdentifier(c.name) && c.name.text === name && (c.parent.flags & ts.NodeFlags.Const) !== 0) found = c;
    ts.forEachChild(c, look);
  };
  ts.forEachChild(fn, look);
  return found;
}

const fileBindings: WeakMap<ts.SourceFile, FileBindings> = new WeakMap();
/** The provenance bindings of one source, built once per parse. */
function bindingsOf(source: ts.SourceFile): FileBindings {
  const cached = fileBindings.get(source);
  if (cached) return cached;
  // Every declaration name, by name, with its scope.
  const decls: Map<string, { id: ts.Identifier; scope: ts.Node; block: ts.Node | null }[]> = new Map();
  const withStatement = { found: false };
  const gather = (n: ts.Node): void => {
    if (ts.isWithStatement(n)) withStatement.found = true;
    if (ts.isIdentifier(n) && isDeclarationName(n)) {
      const list = decls.get(n.text) ?? [];
      list.push({ id: n, ...declarationScope(n) });
      decls.set(n.text, list);
    }
    ts.forEachChild(n, gather);
  };
  gather(source);
  // name -> scope -> its declarations there
  const byScope: Map<string, Map<ts.Node, { id: ts.Identifier; scope: ts.Node; block: ts.Node | null }[]>> = new Map();
  for (const [name, list] of decls) {
    const m: Map<ts.Node, { id: ts.Identifier; scope: ts.Node; block: ts.Node | null }[]> = new Map();
    for (const d of list) m.set(d.scope, [...(m.get(d.scope) ?? []), d]);
    byScope.set(name, m);
  }
  const resolve = (ref: ts.Identifier): ts.Identifier | "global" | null => {
    if (withStatement.found) return null; // `with` makes every free name ambiguous
    const scopes = byScope.get(ref.text);
    if (!scopes) return "global";
    for (let s = parentOf(ref); s; s = parentOf(s)) {
      const here = scopes.get(s);
      if (!here) continue;
      if (here.length > 1) return null; // declared twice in one scope (or in two blocks of it): fail closed
      const { id, block } = must(here[0]);
      if (block && !(ref.pos >= block.pos && ref.end <= block.end)) return null; // confined to a block the reference is not in
      return id;
    }
    return "global";
  };
  const fb: FileBindings = { bindings: new Map(), resolve, declarations: (name) => decls.get(name) ?? [] };

  // Bindings: static imports, then const declarations of require(...) / import(...) and of `<fs>.promises` / `<path>.posix`.
  for (const st of source.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !st.importClause || st.importClause.phaseModifier === ts.SyntaxKind.TypeKeyword) continue;
    const mod = provenanceModule(st.moduleSpecifier.text);
    if (mod === null) continue;
    const c = st.importClause;
    const whole = mod === "vitest" ? "vitest-ns" : mod; // a default or namespace import of vitest is the module, not vi
    if (c.name) fb.bindings.set(c.name, { kind: "module", mod: whole });
    if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) fb.bindings.set(c.namedBindings.name, { kind: "module", mod: whole });
    if (c.namedBindings && ts.isNamedImports(c.namedBindings)) for (const el of c.namedBindings.elements) {
      if (el.isTypeOnly) continue;
      const imported = (el.propertyName ?? el.name).text;
      if (mod === "vitest") { if (!VITEST_NOT_VI.has(imported)) fb.bindings.set(el.name, { kind: "module", mod }); } // vi unless allowlisted
      else if ((mod === "fs" && imported === "promises") || (mod === "path" && imported === "posix")) fb.bindings.set(el.name, { kind: "module", mod });
      else fb.bindings.set(el.name, { kind: "fn", mod, name: imported });
    }
  }
  const constDecls: ts.VariableDeclaration[] = [];
  const consts = (n: ts.Node): void => {
    if (ts.isVariableDeclaration(n) && n.initializer && (n.parent.flags & ts.NodeFlags.Const) !== 0) constDecls.push(n);
    ts.forEachChild(n, consts);
  };
  consts(source);
  for (let pass = 0; pass < 2; pass++) for (const d of constDecls) { // two passes: a binding made from one declared later
    const mod = moduleValue(must(d.initializer), fb);
    if (mod === null) continue;
    if (ts.isIdentifier(d.name)) fb.bindings.set(d.name, { kind: "module", mod }); // an alias: const v = vi, const fs = require("fs")
    else if (ts.isObjectBindingPattern(d.name)) for (const el of d.name.elements) {
      if (el.dotDotDotToken || el.initializer || !ts.isIdentifier(el.name)) continue;
      const imported = el.propertyName ? (ts.isIdentifier(el.propertyName) || ts.isStringLiteral(el.propertyName) ? el.propertyName.text : null) : el.name.text;
      if (imported === null) continue;
      if (mod === "vitest-ns") { if (!VITEST_NOT_VI.has(imported)) fb.bindings.set(el.name, { kind: "module", mod: "vitest" }); continue; } // const { vi } = vitest
      const nested = (mod === "fs" && imported === "promises") || (mod === "path" && imported === "posix");
      fb.bindings.set(el.name, nested ? { kind: "module", mod } : { kind: "fn", mod, name: imported });
    }
  }

  fileBindings.set(source, fb);
  return fb;
}

interface FileTampering {
  /** `<mod>.<name>` or `<mod>.*` that a mock, a spy or a write in this file may replace: never trusted here. */
  tampered: Set<string>;
  /** What tampered with them, for the census's pinned list. */
  tampering: string[];
}
const fileTampering: WeakMap<ts.SourceFile, FileTampering> = new WeakMap();
/** What in one source may replace a trusted provenance function, built once per parse. */
function tamperingOf(ctx: Ctx): FileTampering {
  const source = ctx.source;
  const cached = fileTampering.get(source);
  if (cached) return cached;
  const t: FileTampering = { tampered: new Set(), tampering: [] };
  // Every binding, require and mock of fs or path names the module in a string literal: a file with none cannot tamper with them.
  if (!/["'`](node:)?(fs|path)(\/promises|\/posix)?["'`]/.test(source.text)) { fileTampering.set(source, t); return t; }
  const fb = bindingsOf(source);
  // Tampering: a module mock, a spy, or a write on a module binding may replace a trusted function, here and in what this file loads.
  const taint = (given: ProvenanceModule, givenName: string, what: string): void => {
    // the vitest module carries vi: anything done to it may replace vi
    const [mod, name] = given === "vitest-ns" ? ["vitest", "*"] : [given, givenName];
    t.tampered.add(`${mod}.${name}`);
    t.tampering.push(`${what}: ${mod}.${name}`);
  };
  // Only these can be module values (moduleValue's three cases), so nothing else is resolved: a cheap filter, never a decision.
  const names = new Set([...fb.bindings.keys()].map((id) => id.text));
  const maybeModule = (e: ts.Expression): boolean => {
    const x = bare(e);
    if (ts.isIdentifier(x)) return names.has(x.text);
    if (ts.isPropertyAccessExpression(x)) return NESTED_MODULES.has(x.name.text);
    if (ts.isElementAccessExpression(x)) return maybeModule(x.expression);
    return ts.isCallExpression(x) && ((ts.isIdentifier(x.expression) && x.expression.text === "require") || isGetBuiltinModule(x.expression) || isModuleRequire(x.expression) || x.expression.kind === ts.SyntaxKind.ImportKeyword);
  };
  const look = (n: ts.Node): void => {
    if (ts.isTypeNode(n)) return; // a type changes nothing at run time
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      // vi.mock, vi["doMock"]; a computed method on a receiver (vi[k](...)) may be either (workspaces-kj5)
      const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text
        : ts.isElementAccessExpression(callee) ? (ts.isStringLiteralLike(callee.argumentExpression) ? callee.argumentExpression.text : "<computed>") : "";
      const arg0 = n.arguments[0] ? bare(n.arguments[0]) : undefined;
      // a computed method counts only on vitest's vi (or a free vi / jest global): client[method](...) is not a mock
      const mockReceiver = (e: ts.Expression): boolean => {
        const x = bare(e);
        const m = moduleValue(x, fb); // vi, or the vitest module itself (CoS ruling: a namespace or default import is treated as vi too)
        return m === "vitest" || m === "vitest-ns" || (ts.isIdentifier(x) && ["vi", "jest"].includes(x.text) && fb.resolve(x) === "global");
      };
      const mockCall = method === "mock" || method === "doMock" || (method === "<computed>" && ts.isElementAccessExpression(callee) && mockReceiver(callee.expression));
      if (mockCall && !(arg0 && ts.isStringLiteralLike(arg0) && method !== "<computed>")) {
        // FAIL CLOSED (workspaces-kj5): a mock whose module it cannot read may replace any of them
        for (const mod of ["fs", "path", "vitest"] as const) taint(mod, "*", `${method} with a module it cannot read`);
      } else if (mockCall && arg0 && ts.isStringLiteralLike(arg0) && /^vitest(\/|$)/.test(arg0.text)) {
        // workspaces-auz (Jim: one blunt rule): a file that mocks vitest itself (or a vitest subpath) trusts no provenance binding
        for (const mod of ["fs", "path", "vitest"] as const) taint(mod, "*", `${method}("${arg0.text}") mocks vitest itself`);
      } else if (mockCall && arg0 && ts.isStringLiteralLike(arg0)) {
        const mod = provenanceModule(arg0.text);
        if (mod !== null) {
          const over = mockOverrides(n.arguments[1], arg0.text, fb);
          if (over === "*") taint(mod, "*", `${method}("${arg0.text}") factory not read`);
          else for (const name of over) {
            // a mock of vitest replaces exports of the module: vi itself, or (read fail closed) a hoisted export
            if (mod === "vitest" ? PROVENANCE_NAMES["vitest-ns"].has(name) || PROVENANCE_NAMES.vitest.has(name) : PROVENANCE_NAMES[mod].has(name)) {
              taint(mod, mod === "vitest" ? "*" : name, `${method}("${arg0.text}") replaces ${name}`);
            }
          }
        }
      }
    }
    if ((ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) && maybeModule(n.expression) && writeKind(n).kind !== "read") {
      const mod = moduleValue(n.expression, fb);
      const name = ts.isPropertyAccessExpression(n) ? n.name.text : "*";
      if (mod !== null && (name === "*" || PROVENANCE_NAMES[mod].has(name))) taint(mod, name, `a write to a ${mod} binding's member`);
    }
    // A module value (a binding, `<fs>.promises`, `<path>.posix`, require("m")) may only be read through a member, or aliased by a const
    // (itself tracked). Handed to anything else (a spy, Object.assign, a function, an object, an export) it may be changed there.
    if (ts.isExpression(n) && maybeModule(n) && ((ts.isIdentifier(n) && isReference(n)) || ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isCallExpression(n))) {
      const mod = moduleValue(n, fb);
      if (mod !== null) {
        let top: ts.Node = n;
        while (ts.isParenthesizedExpression(top.parent) || ts.isAsExpression(top.parent) || ts.isNonNullExpression(top.parent)
          || ts.isSatisfiesExpression(top.parent) || ts.isAwaitExpression(top.parent) || ts.isTypeAssertionExpression(top.parent)) top = top.parent;
        const p = top.parent;
        // a member; an element only with a literal key that is not a nested module (fs["promises"] would escape the tracking)
        const member = (ts.isPropertyAccessExpression(p) && p.expression === top)
          || (ts.isElementAccessExpression(p) && p.expression === top && ts.isStringLiteralLike(p.argumentExpression) && !NESTED_MODULES.has(p.argumentExpression.text));
        const alias = ts.isVariableDeclaration(p) && p.initializer === top && (p.parent.flags & ts.NodeFlags.Const) !== 0
          && (ts.isIdentifier(p.name) || ts.isObjectBindingPattern(p.name));
        const spy = ts.isCallExpression(p) && p.arguments[0] === top && calleeName(p) === "spyOn";
        const at = ts.isCallExpression(p) ? p.arguments.indexOf(top as ts.Expression) : -1;
        // fs.link.bind(fs), fs.x.call(fs, ...): the module as `this` of its own function
        const ownThis = at === 0 && ts.isCallExpression(p) && ts.isPropertyAccessExpression(p.expression) && ["bind", "call", "apply"].includes(p.expression.name.text)
          && ts.isPropertyAccessExpression(p.expression.expression) && moduleValue(p.expression.expression.expression, fb) === mod;
        // handed to a function (resolved by declaration) whose parameter only ever reads it
        const reader = at >= 0 && !ownThis && ts.isCallExpression(p) && ts.isIdentifier(p.expression) && paramOnlyRead(p.expression, at, ctx, new Set());
        if (spy) {
          const m = p.arguments[1] ? bare(p.arguments[1]) : undefined;
          if (!m || !ts.isStringLiteralLike(m)) taint(mod, "*", "spyOn with a computed name");
          else if (PROVENANCE_NAMES[mod].has(m.text)) taint(mod, m.text, `spyOn(<${mod}>, "${m.text}")`);
        } else if (!member && !alias && !ownThis && !reader && !ts.isTypeQueryNode(p)) taint(mod, "*", `a ${mod} module value handed on (${p.getText(source).replace(/\s+/g, " ").slice(0, 60)})`);
      }
    }
    ts.forEachChild(n, look);
  };
  look(source);
  fileTampering.set(source, t);
  return t;
}

/**
 * Whether argument `index` of a call of `callee` is only ever read inside the function the call resolves to: its parameter used only as
 * `p.member` (not written), spread, in a type, or handed on to another parameter of this kind. A cycle proves nothing.
 */
function paramOnlyRead(callee: ts.Identifier, index: number, ctx: Ctx, seen: Set<string>): boolean {
  const r = resolveFunction(callee, ctx);
  const param = r?.fn.parameters[index];
  if (!r || !param || param.dotDotDotToken || !ts.isIdentifier(param.name) || !r.fn.body) return false;
  const key = memoKey("param", r.ctx.abs, r.fn.pos, index);
  if (seen.has(key)) return false;
  seen.add(key);
  const fb = bindingsOf(r.ctx.source); const name = param.name;
  /** Whether this use of the module only reads it. A nested module (m.promises, m.posix, or m[<computed>]) is a module too: its own
   *  use must only read it (workspaces-kj5: a helper wrote, aliased, Object.assign'ed or spied on m.promises). */
  const onlyRead = (use: ts.Node): boolean => {
    let top: ts.Node = use;
    while (ts.isParenthesizedExpression(top.parent) || ts.isAsExpression(top.parent) || ts.isNonNullExpression(top.parent) || ts.isSatisfiesExpression(top.parent)) top = top.parent;
    const p = top.parent;
    if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === top) {
      if (writeKind(p).kind !== "read") return false;
      const key = ts.isPropertyAccessExpression(p) ? p.name.text : ts.isStringLiteralLike(p.argumentExpression) ? p.argumentExpression.text : null;
      return key === null || NESTED_MODULES.has(key) ? onlyRead(p) : true;
    }
    if (ts.isSpreadAssignment(p) || ts.isSpreadElement(p) || ts.isTypeQueryNode(p)) return true; // copied or typed: the module is unchanged
    if (ts.isCallExpression(p) && ts.isIdentifier(p.expression) && p.arguments.includes(top as ts.Expression)) {
      return paramOnlyRead(p.expression, p.arguments.indexOf(top as ts.Expression), r.ctx, seen);
    }
    return false;
  };
  let ok = true;
  const look = (c: ts.Node): void => {
    if (!ok || ts.isTypeNode(c)) return;
    if (ts.isIdentifier(c) && c.text === name.text && isReference(c) && fb.resolve(c) === name && !onlyRead(c)) ok = false;
    ts.forEachChild(c, look);
  };
  look(r.fn.body);
  return ok;
}

/** Whether `id` is a name that refers to a binding (not a declaration's name, a member or property name, or a label). */
function isReference(id: ts.Identifier): boolean {
  const p = id.parent;
  if (isDeclarationName(id)) return false;
  if ((ts.isPropertyAccessExpression(p) && p.name === id) || (ts.isQualifiedName(p) && p.right === id)) return false;
  if ((ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isMethodDeclaration(p) || ts.isPropertySignature(p) || ts.isMethodSignature(p)
    || ts.isGetAccessorDeclaration(p) || ts.isSetAccessorDeclaration(p) || ts.isEnumMember(p) || ts.isJsxAttribute(p)) && p.name === id) return false;
  if ((ts.isImportSpecifier(p) || ts.isExportSpecifier(p) || ts.isBindingElement(p)) && p.propertyName === id) return false;
  if (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p)) return false;
  return true;
}

/** `<module>.<name>` when `call` calls Node's own function through a binding this file makes, untampered; null for any other callee. */
function nodeFunction(call: ts.CallExpression, ctx: Ctx): string | null {
  const fb = bindingsOf(ctx.source);
  const c = call.expression;
  let mod: ProvenanceModule | null = null; let name = "";
  if (ts.isIdentifier(c)) {
    const d = fb.resolve(c);
    const b = d && d !== "global" ? fb.bindings.get(d) : undefined;
    if (b?.kind === "fn") { mod = b.mod; name = b.name; }
  } else if (ts.isPropertyAccessExpression(c)) {
    mod = moduleValue(c.expression, fb); name = c.name.text;
  }
  const t = tamperingOf(ctx);
  if (mod === null || t.tampered.has(`${mod}.${name}`) || t.tampered.has(`${mod}.*`)) return null;
  return `${mod}.${name}`;
}

/** Whether dirname(`p`) is a made directory: `p` is join(<made>, "<one name>"), directly or through a name only ever given such joins. */
function parentIsMade(p: ts.Expression, ctx: Ctx, seen: Memo): boolean {
  const oneName = (x: ts.Expression): boolean => staysInside(x) && !/[\\/]/.test((x as ts.StringLiteral).text);
  const isChildJoin = (x: ts.Expression): boolean => {
    const j = bare(x);
    return ts.isCallExpression(j) && JOINS.has(nodeFunction(j, ctx) ?? "") && j.arguments.length === 2 && oneName(must(j.arguments[1])) && madeValue(must(j.arguments[0]), ctx, seen);
  };
  const x = bare(p);
  if (isChildJoin(x)) return true;
  if (!ts.isIdentifier(x)) return false;
  const scope = declaringScope(x, x.text);
  const values = scope ? valuesOf(scope, x.text) : null;
  return !!values && values.length > 0 && values.every((g) => "expr" in g && isChildJoin(g.expr));
}

/** Whether `v` is the mkdtemp root itself: a mkdtemp call, the realpath of one, or a name whose every value is one. Nothing joined under it. */
function rootValue(v: ts.Expression, ctx: Ctx, seen: Memo): boolean {
  const e = bare(v);
  if (ts.isCallExpression(e)) {
    const fn = nodeFunction(e, ctx);
    if (fn !== null && MKDTEMP.has(fn)) return true;
    if (fn !== null && REALPATH.has(fn)) return e.arguments.length === 1 && rootValue(must(e.arguments[0]), ctx, seen);
    if (!ts.isIdentifier(e.expression)) return false;
    // a helper (this file, or a relative import) whose every return is the root itself
    const r = resolveFunction(e.expression, ctx);
    if (!r) return false;
    return memo(seen, memoKey("rootfn", r.ctx.abs, r.fn.pos), () => {
      const returns = returnsOf(r.fn);
      return !!returns && returns.every((ret) => rootValue(ret, r.ctx, seen));
    });
  }
  if (!ts.isIdentifier(e)) return false;
  const scope = declaringScope(e, e.text);
  if (!scope) return false;
  return memo(seen, memoKey("root", ctx.abs, e.text, scope.pos), () => {
    const values = valuesOf(scope, e.text);
    return !!values && values.length > 0 && values.every((g) => "expr" in g && rootValue(g.expr, ctx, seen));
  });
}

/** Whether expression `v` can only evaluate to a directory made with mkdtemp, or to nothing (null, undefined). */
function madeValue(v: ts.Expression, ctx: Ctx, seen: Memo): boolean {
  const e = bare(v);
  if (e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined")) return true;
  if ((ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) && e.text === "") return true; // "": a forced delete of it removes nothing
  if (ts.isIdentifier(e)) return identifierMade(e, e.text, ctx, seen);
  if (ts.isCallExpression(e) && JOINS.has(nodeFunction(e, ctx) ?? "") && e.arguments.length >= 2) {
    const [base, ...rest] = e.arguments;
    return madeValue(must(base), ctx, seen) && rest.every(staysInside); // a literal path inside a made directory
  }
  if (ts.isConditionalExpression(e)) return madeValue(e.whenTrue, ctx, seen) && madeValue(e.whenFalse, ctx, seen);
  if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) {
    return madeValue(e.left, ctx, seen) && madeValue(e.right, ctx, seen);
  }
  if (ts.isCallExpression(e)) {
    const name = calleeName(e);
    const fn = nodeFunction(e, ctx);
    if (fn !== null && MKDTEMP.has(fn)) return true;
    if (fn === "vitest.hoisted" && e.arguments.length === 1) { // vi.hoisted(() => ...) returns what its callback returns
      const fn = bare(must(e.arguments[0]));
      if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) { const rets = returnsOf(fn); return !!rets && rets.every((r) => madeValue(r, ctx, seen)); }
      return false;
    }
    if (fn === DIRNAME && e.arguments.length === 1) return parentIsMade(must(e.arguments[0]), ctx, seen);
    // the made directory itself, resolved; a path joined under it may be a link out of it (verify-sec, part 2 #1)
    if (fn !== null && REALPATH.has(fn) && e.arguments.length === 1) return rootValue(must(e.arguments[0]), ctx, seen);
    if (ts.isPropertyAccessExpression(e.expression) && ["pop", "shift"].includes(name) && e.arguments.length === 0) {
      const src = arraySource(e.expression.expression);
      return src !== null && arrayElementsMade(src, src.text, ctx, seen);
    }
    if (ts.isIdentifier(e.expression)) return helperMade(e.expression, null, ctx, seen);
    return false;
  }
  if (ts.isPropertyAccessExpression(e)) {
    if (e.expression.kind === ts.SyntaxKind.ThisKeyword) return classFieldMade(e, e.name.text, ctx, seen);
    return propertyMade(e.expression, e.name.text, ctx, seen);
  }
  return false;
}

/** A literal path part that cannot leave the directory it is joined to. */
const staysInside = (e: ts.Expression): boolean => (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e))
  && e.text !== "" && !e.text.startsWith("/") && !e.text.split(/[\\/]/).includes("..");

function provableTarget(target: ts.Expression, ctx: Ctx): boolean {
  const e = bare(target);
  if (e.kind === ts.SyntaxKind.NullKeyword) return false;
  if (ts.isCallExpression(e) && JOINS.has(nodeFunction(e, ctx) ?? "") && e.arguments.length >= 2) {
    const [base, ...rest] = e.arguments;
    return madeValue(must(base), ctx, new Map()) && rest.every(staysInside);
  }
  return madeValue(e, ctx, new Map());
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
    if (ts.isSpreadAssignment(p) || ts.isComputedPropertyName(p.name)) { yes = true; continue; }
    const named = ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNoSubstitutionTemplateLiteral(p.name) ? p.name.text : null;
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
function shellDelete(call: ts.CallExpression, source: ts.SourceFile, firstWord?: string): "tree" | "single" | null {
  const text = [firstWord ?? "", ...call.arguments.map((a) => a.getText(source))].join(" ");
  if (TREE_COMMANDS.test(text)) return "tree";
  // The words of the command: string literals in an args array, or a command string split on spaces.
  const words: (string | null)[] = []; // null: a word that is not a literal
  for (const [i, a] of call.arguments.entries()) {
    if (i === 0 && firstWord !== undefined) { words.push(...firstWord.split(/\s+/).filter(Boolean)); continue; } // the resolved command word
    const x = bare(a);
    if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) words.push(...x.text.split(/\s+/).filter(Boolean));
    else if (ts.isArrayLiteralExpression(x)) for (const el of x.elements) {
      const y = bare(el);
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

const parsed: Map<string, ts.SourceFile | null> = new Map();
/** Reads and parses a module once per run; null when there is no such file. */
function loadModule(abs: string): ts.SourceFile | null {
  if (!parsed.has(abs)) {
    let text: string | null = null;
    try { text = readFileSync(abs, "utf8"); } catch { /* not this candidate */ }
    parsed.set(abs, text === null ? null : ts.createSourceFile(abs, text, ts.ScriptTarget.Latest, true));
  }
  return parsed.get(abs) ?? null;
}

/**
 * The recursive deletes in one source, and how many non-recursive forced deletes (single entries) it has. `absPath`, when given, lets
 * the census read the relative modules the source imports, so a temp-making helper defined in one is traced.
 *
 * FAIL CLOSED on how a delete is reached (verify-sec, second re-review; CoS rulings 1-2). A delete primitive (fs rm / rmSync / rmdir /
 * rmdirSync, from fs or fs/promises, and every export of rimraf, trash or del) is read as a delete only in a recognised direct call:
 * `rmSync(...)` under its own name, or `<x>.rmSync(...)`. Every other reach counts as an unprovable tree delete: an import alias, a
 * destructured binding, a computed member (`fs["rmSync"]`, `fs[k]` on an fs binding), `.call` / `.apply` / `.bind`, or the function
 * handed on as a value. A child_process function (resolved through its import, aliased or not, or a namespace / default / require
 * binding) whose command word is not a string literal is an unprovable tree delete too; one used as a value is as well.
 */
export function scanDeletes(fileName: string, text: string, absPath?: string): DeleteCensus {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const ctx: Ctx = { source, abs: absPath ?? null, load: loadModule };
  const recursive: RecursiveDelete[] = [];
  let forcedSingle = 0;
  let dynamicCode = 0;
  const add = (site: ts.Node, target: ts.Expression | undefined, provable: boolean, callee?: string): void => {
    const t = target ? target.getText(source).replace(/\s+/g, " ") : site.getText(source).replace(/\s+/g, " ").slice(0, 120);
    recursive.push({
      key: `${fileName}|${enclosingName(site, source)}|${t}`,
      line: source.getLineAndCharacterOfPosition(site.getStart(source)).line + 1,
      callee: callee ?? (ts.isCallExpression(site) ? calleeName(site) : site.getText(source).slice(0, 40)), target: t, provable,
    });
  };

  // Bindings that name a module of interest: fs namespaces, child_process namespaces, and imported functions (local -> imported name).
  const fsNs: Set<string> = new Set(); const cpNs: Set<string> = new Set();
  const destructured: Set<ts.Node> = new Set(); // each destructured delete or spawn binding is one listed site
  const deleteFns: Map<string, string> = new Map(); // local name -> the delete function it is (from fs, or any export of a delete module)
  const cpFns: Map<string, string> = new Map(); // local name -> the child_process function it is
  const moduleOf = (e: ts.Expression | undefined): string | null => {
    const x = e ? bare(e) : undefined;
    if (x && ts.isCallExpression(x) && (ts.isIdentifier(x.expression) && x.expression.text === "require" || isGetBuiltinModule(x.expression) || isModuleRequire(x.expression) || x.expression.kind === ts.SyntaxKind.ImportKeyword)
      && x.arguments[0] && ts.isStringLiteral(x.arguments[0])) return x.arguments[0].text;
    if (x && ts.isIdentifier(x)) return fsNs.has(x.text) ? "fs" : cpNs.has(x.text) ? "child_process" : null;
    if (x && ts.isPropertyAccessExpression(x) && x.name.text === "promises" && moduleOf(x.expression) !== null && FS_MODULES.test(must(moduleOf(x.expression)))) return "fs/promises";
    return null;
  };
  const bindModule = (local: string, mod: string, imported: string | null): void => {
    // workspaces-tf5: a binding of fs's `promises` export is an fs namespace too (import { promises as fsp }, { promises: fsp } = require)
    if (FS_MODULES.test(mod)) { if (imported === null || imported === "promises") fsNs.add(local); else if (FS_DELETES.has(imported)) deleteFns.set(local, imported); }
    else if (CHILD_PROCESS.test(mod)) { if (imported === null) cpNs.add(local); else if (CP_FUNCTIONS.has(imported)) cpFns.set(local, imported); }
    else if (DELETE_MODULES.test(mod)) deleteFns.set(local, imported ?? "default");
  };
  const collect = (n: ts.Node): void => {
    if (ts.isImportDeclaration(n) && ts.isStringLiteral(n.moduleSpecifier) && n.importClause) {
      const mod = n.moduleSpecifier.text; const c = n.importClause;
      if (c.name) bindModule(c.name.text, mod, DELETE_MODULES.test(mod) ? "default" : null);
      if (c.namedBindings && ts.isNamespaceImport(c.namedBindings)) bindModule(c.namedBindings.name.text, mod, null);
      if (c.namedBindings && ts.isNamedImports(c.namedBindings)) for (const el of c.namedBindings.elements) bindModule(el.name.text, mod, (el.propertyName ?? el.name).text);
    }
    if (ts.isVariableDeclaration(n) && n.initializer) {
      const mod = moduleOf(n.initializer);
      if (mod !== null && ts.isIdentifier(n.name)) bindModule(n.name.text, mod, null);
      if (mod !== null && ts.isObjectBindingPattern(n.name)) for (const el of n.name.elements) {
        const imported = el.propertyName ? el.propertyName.getText(source) : ts.isIdentifier(el.name) ? el.name.text : "";
        if (ts.isIdentifier(el.name)) bindModule(el.name.text, mod, imported);
        if ((FS_MODULES.test(mod) && FS_DELETES.has(imported) || CHILD_PROCESS.test(mod) && CP_FUNCTIONS.has(imported)) && !destructured.has(el)) {
          destructured.add(el);
          add(el, undefined, false, `destructured ${imported}`);
        }
      }
    }
    ts.forEachChild(n, collect);
  };
  collect(source);
  collect(source); // a second pass sees bindings made from bindings declared later in the file

  const isImportName = (id: ts.Identifier): boolean => ts.isImportSpecifier(id.parent) || ts.isImportClause(id.parent) || ts.isNamespaceImport(id.parent)
    || (ts.isBindingElement(id.parent) && (id.parent.name === id || id.parent.propertyName === id)) || (ts.isVariableDeclaration(id.parent) && id.parent.name === id)
    // a property or member NAME is not a reference (`{ spawn: ... }`, `spawn() {}`, `spawn: SpawnFn`); a shorthand `{ spawn }` is, and counts
    || ((ts.isPropertyAssignment(id.parent) || ts.isMethodDeclaration(id.parent) || ts.isPropertyDeclaration(id.parent) || ts.isPropertySignature(id.parent)
      || ts.isMethodSignature(id.parent) || ts.isGetAccessorDeclaration(id.parent) || ts.isSetAccessorDeclaration(id.parent)) && id.parent.name === id)
    || (ts.isParameter(id.parent) && id.parent.name === id) || (ts.isFunctionDeclaration(id.parent) && id.parent.name === id);
  const directCallee = (n: ts.Node): ts.CallExpression | null => ts.isCallExpression(n.parent) && n.parent.expression === n ? n.parent : null;

  const classify = (call: ts.CallExpression, fn: string): void => {
    if (FS_DELETES.has(fn)) {
      if (recursiveOption(call.arguments[1]) === "yes") add(call, call.arguments[0], call.arguments[0] ? provableTarget(call.arguments[0], ctx) : false);
      else if (call.arguments[1]) forcedSingle++;
    } else add(call, call.arguments[0], call.arguments[0] ? provableTarget(call.arguments[0], ctx) : false); // rimraf / trash / del
  };
  /** The command word as a literal (CoS ruling 2, narrowed 17:46Z): a string literal; process.execPath (node, never a delete); or a name
   *  whose only value anywhere is one string literal (traced fail closed by valuesOf). Null for anything else. */
  const commandWord = (e: ts.Expression | undefined): string | null => {
    const x = e ? bare(e) : undefined;
    if (!x) return null;
    if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) return x.text;
    if (ts.isPropertyAccessExpression(x) && x.name.text === "execPath"
      && (ts.isIdentifier(x.expression) && x.expression.text === "process"
        || ts.isPropertyAccessExpression(x.expression) && x.expression.name.text === "process" && ts.isIdentifier(x.expression.expression) && x.expression.expression.text === "globalThis")) return "node"; // process.execPath, also as globalThis.process.execPath
    if (ts.isIdentifier(x)) {
      const scope = declaringScope(x, x.text);
      const values = scope ? valuesOf(scope, x.text) : null;
      const first = values && values.length === 1 ? must(values[0]) : undefined;
      const only = first && "expr" in first ? bare(first.expr) : undefined;
      if (only && (ts.isStringLiteral(only) || ts.isNoSubstitutionTemplateLiteral(only))) return only.text;
    }
    return null;
  };
  const spawned = (call: ts.CallExpression): void => {
    const word = commandWord(call.arguments[0]);
    if (word === null) { add(call, call.arguments[0], false); return; } // ruling 2: a command word it cannot read is listed
    const how = shellDelete(call, source, word);
    if (how === "tree") add(call, call.arguments[1] ?? call.arguments[0], false);
    else if (how === "single") forcedSingle++;
  };

  const visit = (n: ts.Node): void => {
    if (ts.isTypeNode(n)) return;
    // CoS ruling 3, closed in workspaces-tf5: EVERY reference to eval or Function counts, not only a direct call or `new`
    // (const run = eval, eval.call(...), const Fn = Function; new Fn(...)). A property or member of that name is not one.
    if (ts.isIdentifier(n) && (n.text === "eval" || n.text === "Function") && !isImportName(n)
      && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) dynamicCode++;
    if (ts.isIdentifier(n) && !isImportName(n)) {
      const del = deleteFns.get(n.text); const cp = cpFns.get(n.text);
      const asMember = ts.isPropertyAccessExpression(n.parent) && n.parent.name === n;
      if (!asMember && del !== undefined) {
        const call = directCallee(n);
        if (call && n.text === del && FS_DELETES.has(del)) classify(call, del); // rmSync(...) under its own name
        else if (call && TREE_DELETES.test(n.text) && n.text === del) classify(call, n.text); // rimraf(...) imported as itself
        else add(call ?? n, undefined, false, `${n.text} (${del})`); // an alias, another name for a delete module's export, or a value
      } else if (!asMember && cp !== undefined) {
        const call = directCallee(n);
        if (call) spawned(call); else add(n, undefined, false, `${n.text} (child_process ${cp}) as a value`);
      } else if (!asMember) {
        // Not bound by an import this file shows: a delete or spawn name called directly still counts (fail closed).
        const call = directCallee(n);
        if (call && FS_DELETES.has(n.text) && call.arguments.length >= 1) classify(call, n.text);
        else if (call && TREE_DELETES.test(n.text) && call.arguments.length >= 1) classify(call, n.text);
        else if (call && CP_FUNCTIONS.has(n.text)) spawned(call);
      }
    }
    if (ts.isPropertyAccessExpression(n)) {
      const name = n.name.text; const call = directCallee(n);
      const onCp = ts.isIdentifier(n.expression) && cpNs.has(n.expression.text) || moduleOf(n.expression) !== null && CHILD_PROCESS.test(must(moduleOf(n.expression)));
      if (FS_DELETES.has(name) && !(/^(db|database|client|map|set)$/i.test(n.expression.getText(source)))) {
        if (call) { if (call.arguments.length >= 1) classify(call, name); }
        else add(n, undefined, false, `${name} not called directly`); // .call / .apply / .bind, or handed on
      } else if (onCp && CP_FUNCTIONS.has(name)) {
        if (call) spawned(call); else add(n, undefined, false, `child_process ${name} as a value`);
      } else if (call && SPAWNS.has(name) && !onCp) {
        // an exec / spawn name on something not known to be child_process: only an rm it can see counts
        const how = shellDelete(call, source);
        if (how === "tree") add(call, call.arguments[1] ?? call.arguments[0], false);
        else if (how === "single") forcedSingle++;
      }
    }
    if (ts.isElementAccessExpression(n)) {
      const k = n.argumentExpression;
      const literal = ts.isStringLiteral(k) || ts.isNoSubstitutionTemplateLiteral(k) ? k.text : null;
      const onFs = ts.isIdentifier(n.expression) && fsNs.has(n.expression.text) || (FS_MODULES.exec((moduleOf(n.expression) ?? ""))) !== null;
      const onCp = ts.isIdentifier(n.expression) && cpNs.has(n.expression.text);
      if ((literal !== null && (FS_DELETES.has(literal) || CP_FUNCTIONS.has(literal) && onCp)) || (literal === null && (onFs || onCp))) {
        add(directCallee(n) ?? n, undefined, false, `computed member ${n.getText(source).slice(0, 40)}`);
      }
    }
    if (ts.isCallExpression(n) && !ts.isPropertyAccessExpression(n.expression) && !ts.isIdentifier(n.expression)) { /* e.g. (0, fs.rmSync)(...): its member is seen above */ }
    ts.forEachChild(n, visit);
  };
  visit(source);
  return { recursive, forcedSingle, dynamicCode, tampering: [...new Set(tamperingOf(ctx).tampering)] };
}
