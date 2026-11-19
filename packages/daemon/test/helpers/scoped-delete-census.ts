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
}

const FS_DELETES = new Set(["rmSync", "rm", "rmdirSync", "rmdir"]);
const TREE_DELETES = /^(rimraf|rimrafSync|trash|trashSync)$/;
const SPAWNS = new Set(["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync"]);
/** Modules whose delete functions the census reads, and the delete modules whose every export is a tree delete. */
const FS_MODULES = /^(node:)?fs(\/promises)?$/;
const CHILD_PROCESS = /^(node:)?child_process$/;
const DELETE_MODULES = /^(rimraf|trash|del)$/;
const CP_FUNCTIONS = new Set([...SPAWNS, "fork"]);
const MKDTEMP = new Set(["mkdtempSync", "mkdtemp"]);
const JOINS = new Set(["join", "resolve"]);
const REALPATH = new Set(["realpathSync", "realpath", "resolve"]);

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

/** Per evaluation: a key in progress (null) is a cycle and proves nothing; a finished key keeps its answer. */
type Memo = Map<string, boolean | null>;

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
  for (let n: ts.Node | undefined = at.parent; n; n = n.parent) {
    if (!(isFunctionLike(n) || ts.isSourceFile(n))) continue;
    if (isFunctionLike(n) && n.parameters.some((p) => bindsName(p.name, name))) return n;
    let found = false;
    const look = (c: ts.Node): void => {
      if (found || (c !== n && isFunctionLike(c))) return;
      if (ts.isVariableDeclaration(c) && bindsName(c.name, name)) found = true;
      ts.forEachChild(c, look);
    };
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
 * How an occurrence (a name, `x.p` or `x[i]`) is used: "read"; "assign" when it is itself the left of a plain `=`, `??=` or `||=`
 * (`value` is the right side); "destructure" when it sits in an object pattern that is directly the left of a plain `=`; or "write"
 * for anything else that changes it (a compound assignment, a deeper or array destructuring, a for..of / for..in target, ++ / --,
 * delete). FAIL CLOSED (verify-sec F1): only the first three are ever traced.
 */
function writeKind(node: ts.Node): { kind: "read" } | { kind: "assign"; value: ts.Expression } | { kind: "destructure"; pattern: ts.ObjectLiteralExpression; value: ts.Expression } | { kind: "write" } {
  const p = node.parent;
  if (p && (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p))
    && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken)) return { kind: "write" };
  if (p && ts.isDeleteExpression(p)) return { kind: "write" };
  let top: ts.Node = node;
  while (top.parent && isPatternHop(top.parent) && !(ts.isPropertyAssignment(top.parent) && top.parent.name === top)) top = top.parent;
  const q = top.parent;
  if (q && ts.isBinaryExpression(q) && q.left === top && isAssignment(q.operatorToken.kind)) {
    const k = q.operatorToken.kind;
    const plain = k === ts.SyntaxKind.EqualsToken || k === ts.SyntaxKind.QuestionQuestionEqualsToken || k === ts.SyntaxKind.BarBarEqualsToken;
    if (top === node) return plain ? { kind: "assign", value: q.right } : { kind: "write" };
    // one level of object pattern, directly: ({ name } = v) or ({ key: name } = v)
    const holder = node.parent;
    if (k === ts.SyntaxKind.EqualsToken && ts.isObjectLiteralExpression(top) && holder && holder.parent === top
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
  let unknown = false;
  const look = (c: ts.Node): void => {
    if (unknown || (c !== scope && shadows(c, name)) || ts.isTypeNode(c)) return; // its own binding of the name, or a type (names there bind nothing)
    if (ts.isIdentifier(c) && c.text === name) {
      const p = c.parent;
      if (ts.isVariableDeclaration(p) && p.name === c) {
        const loop = p.parent?.parent;
        if (loop && ts.isForOfStatement(loop) && loop.initializer === p.parent) values.push({ iterated: loop.expression });
        else if (loop && ts.isForInStatement(loop) && loop.initializer === p.parent) unknown = true;
        else if (p.initializer) values.push({ expr: p.initializer });
      } else if (ts.isBindingElement(p) && p.name === c) {
        const pattern = p.parent; const decl = pattern?.parent;
        const key = p.propertyName ? p.propertyName.getText() : name;
        const loop = decl?.parent?.parent;
        if (!ts.isObjectBindingPattern(pattern) || !decl || !ts.isVariableDeclaration(decl)  /* a binding pattern under a declaration is always its name */
          || p.dotDotDotToken || p.initializer || !simpleKey(key)) unknown = true; // nested, array, rest, default or a parameter
        else if (loop && ts.isForOfStatement(loop) && loop.initializer === decl.parent) values.push({ iterated: loop.expression, key });
        else if (loop && ts.isForInStatement(loop)) unknown = true;
        else if (decl.initializer) values.push({ from: decl.initializer, key });
        else unknown = true;
      } else if (ts.isParameter(p) && p.name === c) {
        unknown = true;
      } else {
        const w = writeKind(c);
        if (w.kind === "assign") values.push({ expr: w.value });
        else if (w.kind === "destructure") {
          const holder = c.parent as ts.ShorthandPropertyAssignment | ts.PropertyAssignment;
          const key = ts.isShorthandPropertyAssignment(holder) ? name : holder.name.getText();
          if (simpleKey(key)) values.push({ from: w.value, key }); else unknown = true;
        } else if (w.kind === "write") unknown = true;
      }
    }
    ts.forEachChild(c, look);
  };
  ts.forEachChild(scope, look);
  return unknown ? null : values;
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
  const key = `array:${ctx.abs}:${name}:${at.pos}:${prop}`;
  const element = (e: ts.Expression): boolean => prop === null ? madeValue(e, ctx, seen) : propertyMade(e, prop, ctx, seen);
  return memo(seen, key, () => {
    const scope = declaringScope(at, name);
    if (!scope) return false;
    let ok = true, declared = false;
    const look = (c: ts.Node): void => {
      if (!ok || (c !== scope && shadows(c, name)) || ts.isTypeNode(c)) return; // its own binding of the name, or a type (names there bind nothing)
      if (ts.isIdentifier(c) && c.text === name) {
        const p = c.parent;
        if (ts.isVariableDeclaration(p) && p.name === c) {
          declared = true;
          const init = p.initializer ? bare(p.initializer) : undefined;
          const derived = init && !ts.isArrayLiteralExpression(init) ? arraySource(init) : null; // b.filter(...), b.slice(), [...b]
          if (derived) { if (derived.text === name || !arrayElementsMade(derived, derived.text, ctx, seen, prop)) ok = false; }
          else if (!init || !ts.isArrayLiteralExpression(init) || !init.elements.every((e) => !ts.isSpreadElement(e) && element(e))) ok = false;
        } else if (ts.isPropertyAccessExpression(p) && p.expression === c) {
          const method = p.name.text; const call = p.parent;
          if (method === "push" && ts.isCallExpression(call) && call.expression === p) {
            if (!call.arguments.every((a) => !ts.isSpreadElement(a) && element(a))) ok = false;
          } else if (method === "splice" && ts.isCallExpression(call) && call.expression === p) {
            if (call.arguments.length > 2) ok = false;
          } else if (method === "length" && ts.isBinaryExpression(call) && call.left === p) {
            if (!(call.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isNumericLiteral(call.right) && call.right.text === "0")) ok = false; // a.length = 0 only empties it
          } else if (!ARRAY_READS.has(method)) ok = false;
          else if (writeKind(p).kind !== "read") ok = false; // any other member write is not traced
        } else if (ts.isForOfStatement(p) && p.expression === c) { /* iterated */ }
        else if (ts.isSpreadElement(p) && ts.isArrayLiteralExpression(p.parent)) { /* copied: [...a] */ }
        else if (ts.isElementAccessExpression(p) && p.expression === c && writeKind(p).kind === "read") { /* read a[i] */ }
        else if ((ts.isPrefixUnaryExpression(p) && p.operator === ts.SyntaxKind.ExclamationToken) || ts.isIfStatement(p)) { /* truthiness */ }
        else if (ts.isTypeQueryNode(p) || ts.isPropertyAssignment(p) && p.name === c) { /* not a use */ }
        else if (ts.isCallExpression(p) && ts.isIdentifier(p.expression) && p.expression.text === "expect" && p.arguments[0] === c) { /* read by an assertion */ }
        else ok = false;
      }
      ts.forEachChild(c, look);
    };
    ts.forEachChild(scope, look);
    return ok && declared;
  });
}

/** The array a loop or a pop/shift reads from: `a`, `a.splice(...)`, `a.slice(...)`, `[...a]`; null for anything else. */
function arraySource(e: ts.Expression): ts.Identifier | null {
  const x = bare(e);
  if (ts.isIdentifier(x)) return x;
  if (ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression) && ["splice", "slice", "reverse", "filter"].includes(x.expression.name.text)) return arraySource(x.expression.expression);
  if (ts.isArrayLiteralExpression(x) && x.elements.length === 1 && ts.isSpreadElement(x.elements[0]!)) return arraySource(x.elements[0].expression);
  return null;
}

/** Whether identifier `name`, read at `at`, can only ever hold a made directory (or nothing). */
function identifierMade(at: ts.Node, name: string, ctx: Ctx, seen: Memo): boolean {
  const key = `id:${ctx.abs}:${name}:${declaringScope(at, name)?.pos}`;
  return memo(seen, key, () => {
    const scope = declaringScope(at, name);
    if (scope && isFunctionLike(scope)) {
      // The element parameter of a callback over a made array: a.forEach((d) => ...), a.filter((d) => ...), ...
      const first = scope.parameters[0];
      const call = scope.parent;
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

/** The function named `name` in `source` (a declaration or a const holding an arrow or function expression), exported or not. */
function findFunction(source: ts.SourceFile, name: string): ts.FunctionLikeDeclaration | null {
  let found: ts.FunctionLikeDeclaration | null = null;
  const look = (c: ts.Node): void => {
    if (found) return;
    if (ts.isFunctionDeclaration(c) && c.name?.text === name && c.body) found = c;
    else if (ts.isVariableDeclaration(c) && ts.isIdentifier(c.name) && c.name.text === name && c.initializer) {
      const f = bare(c.initializer);
      if (ts.isArrowFunction(f) || ts.isFunctionExpression(f)) found = f;
    }
    ts.forEachChild(c, look);
  };
  look(source);
  return found;
}

/** Where `name` comes from: this file's own function, or the function a relative import names in its module. */
function resolveFunction(name: string, ctx: Ctx): { fn: ts.FunctionLikeDeclaration; ctx: Ctx } | null {
  const own = findFunction(ctx.source, name);
  if (own) return { fn: own, ctx };
  if (!ctx.abs) return null;
  for (const st of ctx.source.statements) {
    if (!ts.isImportDeclaration(st) || !ts.isStringLiteral(st.moduleSpecifier) || !st.moduleSpecifier.text.startsWith(".")) continue;
    const named = st.importClause?.namedBindings;
    if (!named || !ts.isNamedImports(named)) continue;
    const spec = named.elements.find((e) => e.name.text === name);
    if (!spec) continue;
    const abs = nodePath.resolve(nodePath.dirname(ctx.abs), st.moduleSpecifier.text);
    for (const cand of [abs.replace(/\.js$/, ".ts"), abs.replace(/\.js$/, ".tsx"), abs.replace(/\.mjs$/, ".mts"), abs, `${abs}.ts`]) {
      const source = ctx.load(cand);
      if (!source) continue;
      const fn = findFunction(source, (spec.propertyName ?? spec.name).text);
      return fn ? { fn, ctx: { source, abs: cand, load: ctx.load } } : null;
    }
  }
  return null;
}

/** Every value a function returns (its return statements, not a nested function's; or an arrow's expression body). */
function returnsOf(fn: ts.FunctionLikeDeclaration): ts.Expression[] | null {
  if (!fn.body) return null;
  if (!ts.isBlock(fn.body)) return [fn.body];
  const out: ts.Expression[] = [];
  let bareReturn = false;
  const look = (c: ts.Node): void => {
    if (c !== fn && isFunctionLike(c)) return;
    if (ts.isReturnStatement(c)) { if (c.expression) out.push(c.expression); else bareReturn = true; }
    ts.forEachChild(c, look);
  };
  ts.forEachChild(fn.body, look);
  return bareReturn || out.length === 0 ? null : out;
}

/** Whether every value `fnName(...)` returns is a made directory, or (with `prop`) an object whose `prop` is one. */
function helperMade(fnName: string, prop: string | null, ctx: Ctx, seen: Memo): boolean {
  const r = resolveFunction(fnName, ctx);
  if (!r) return false;
  const key = `fn:${r.ctx.abs}:${fnName}:${prop}`;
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
      else if (p.name && p.name.getText(ctx.source) === prop) last = p;
    }
    if (!last || ts.isSpreadAssignment(last)) return false;
    if (ts.isPropertyAssignment(last)) return madeValue(last.initializer, ctx, seen);
    if (ts.isShorthandPropertyAssignment(last)) return identifierMade(last.name, last.name.text, ctx, seen);
    return false;
  }
  if (ts.isCallExpression(x) && ts.isIdentifier(x.expression)) return helperMade(x.expression.text, prop, ctx, seen);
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
  const key = `field:${ctx.abs}:${cls.pos}:${prop}`;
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

/** Whether dirname(`p`) is a made directory: `p` is join(<made>, "<one name>"), directly or through a name only ever given such joins. */
function parentIsMade(p: ts.Expression, ctx: Ctx, seen: Memo): boolean {
  const oneName = (x: ts.Expression): boolean => staysInside(x) && !/[\\/]/.test((x as ts.StringLiteral).text);
  const isChildJoin = (x: ts.Expression): boolean => {
    const j = bare(x);
    return ts.isCallExpression(j) && JOINS.has(calleeName(j)) && j.arguments.length === 2 && oneName(j.arguments[1]!) && madeValue(j.arguments[0]!, ctx, seen);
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
    const name = calleeName(e);
    if (MKDTEMP.has(name)) return true;
    if (REALPATH.has(name)) return e.arguments.length === 1 && rootValue(e.arguments[0]!, ctx, seen);
    if (!ts.isIdentifier(e.expression)) return false;
    // a helper (this file, or a relative import) whose every return is the root itself
    const r = resolveFunction(e.expression.text, ctx);
    if (!r) return false;
    return memo(seen, `rootfn:${r.ctx.abs}:${e.expression.text}`, () => {
      const returns = returnsOf(r.fn);
      return !!returns && returns.every((ret) => rootValue(ret, r.ctx, seen));
    });
  }
  if (!ts.isIdentifier(e)) return false;
  const scope = declaringScope(e, e.text);
  if (!scope) return false;
  return memo(seen, `root:${ctx.abs}:${e.text}:${scope.pos}`, () => {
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
  if (ts.isCallExpression(e) && JOINS.has(calleeName(e)) && e.arguments.length >= 2) {
    const [base, ...rest] = e.arguments;
    return madeValue(base!, ctx, seen) && rest.every(staysInside); // a literal path inside a made directory
  }
  if (ts.isConditionalExpression(e)) return madeValue(e.whenTrue, ctx, seen) && madeValue(e.whenFalse, ctx, seen);
  if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(e.operatorToken.kind)) {
    return madeValue(e.left, ctx, seen) && madeValue(e.right, ctx, seen);
  }
  if (ts.isCallExpression(e)) {
    const name = calleeName(e);
    if (MKDTEMP.has(name)) return true;
    if (name === "hoisted" && e.arguments.length === 1) { // vi.hoisted(() => ...) returns what its callback returns
      const fn = bare(e.arguments[0]!);
      if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) { const rets = returnsOf(fn); return !!rets && rets.every((r) => madeValue(r, ctx, seen)); }
      return false;
    }
    if (name === "dirname" && e.arguments.length === 1) return parentIsMade(e.arguments[0]!, ctx, seen);
    // the made directory itself, resolved; a path joined under it may be a link out of it (verify-sec, part 2 #1)
    if (REALPATH.has(name) && e.arguments.length === 1) return rootValue(e.arguments[0]!, ctx, seen);
    if (ts.isPropertyAccessExpression(e.expression) && ["pop", "shift"].includes(name) && e.arguments.length === 0) {
      const src = arraySource(e.expression.expression);
      return src !== null && arrayElementsMade(src, src.text, ctx, seen);
    }
    if (ts.isIdentifier(e.expression)) return helperMade(e.expression.text, null, ctx, seen);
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
  if (ts.isCallExpression(e) && JOINS.has(calleeName(e)) && e.arguments.length >= 2) {
    const [base, ...rest] = e.arguments;
    return madeValue(base!, ctx, new Map()) && rest.every(staysInside);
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
function shellDelete(call: ts.CallExpression, source: ts.SourceFile, firstWord?: string): "tree" | "single" | null {
  const text = [firstWord ?? "", ...call.arguments.map((a) => a.getText(source))].join(" ");
  if (TREE_COMMANDS.test(text)) return "tree";
  // The words of the command: string literals in an args array, or a command string split on spaces.
  const words: Array<string | null> = []; // null: a word that is not a literal
  for (const [i, a] of call.arguments.entries()) {
    if (i === 0 && firstWord !== undefined) { words.push(...firstWord.split(/\s+/).filter(Boolean)); continue; } // the resolved command word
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

const parsed = new Map<string, ts.SourceFile | null>();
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
  const fsNs = new Set<string>(); const cpNs = new Set<string>();
  const destructured = new Set<ts.Node>(); // each destructured delete or spawn binding is one listed site
  const deleteFns = new Map<string, string>(); // local name -> the delete function it is (from fs, or any export of a delete module)
  const cpFns = new Map<string, string>(); // local name -> the child_process function it is
  const moduleOf = (e: ts.Expression | undefined): string | null => {
    const x = e ? bare(e) : undefined;
    if (x && ts.isCallExpression(x) && (ts.isIdentifier(x.expression) && x.expression.text === "require" || x.expression.kind === ts.SyntaxKind.ImportKeyword)
      && x.arguments[0] && ts.isStringLiteral(x.arguments[0])) return x.arguments[0].text;
    if (x && ts.isIdentifier(x)) return fsNs.has(x.text) ? "fs" : cpNs.has(x.text) ? "child_process" : null;
    if (x && ts.isPropertyAccessExpression(x) && x.name.text === "promises" && moduleOf(x.expression) !== null && FS_MODULES.test(moduleOf(x.expression)!)) return "fs/promises";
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
      const first = values && values.length === 1 ? values[0]! : undefined;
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
      const onCp = ts.isIdentifier(n.expression) && cpNs.has(n.expression.text) || moduleOf(n.expression) !== null && CHILD_PROCESS.test(moduleOf(n.expression)!);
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
      const onFs = ts.isIdentifier(n.expression) && fsNs.has(n.expression.text) || (moduleOf(n.expression) ?? "").match(FS_MODULES) !== null;
      const onCp = ts.isIdentifier(n.expression) && cpNs.has(n.expression.text);
      if ((literal !== null && (FS_DELETES.has(literal) || CP_FUNCTIONS.has(literal) && onCp)) || (literal === null && (onFs || onCp))) {
        add(directCallee(n) ?? n, undefined, false, `computed member ${n.getText(source).slice(0, 40)}`);
      }
    }
    if (ts.isCallExpression(n) && !ts.isPropertyAccessExpression(n.expression) && !ts.isIdentifier(n.expression)) { /* e.g. (0, fs.rmSync)(...): its member is seen above */ }
    ts.forEachChild(n, visit);
  };
  visit(source);
  return { recursive, forcedSingle, dynamicCode };
}
