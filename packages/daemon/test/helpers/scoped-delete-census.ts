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

/**
 * The recursive deletes in one source, and how many non-recursive forced deletes (single entries) it has.
 *
 * FAIL CLOSED on how a delete is reached (verify-sec, second re-review; CoS rulings 1-2). A delete primitive (fs rm / rmSync / rmdir /
 * rmdirSync, from fs or fs/promises, and every export of rimraf, trash or del) is read as a delete only in a recognised direct call:
 * `rmSync(...)` under its own name, or `<x>.rmSync(...)`. Every other reach counts as an unprovable tree delete: an import alias, a
 * destructured binding, a computed member (`fs["rmSync"]`, `fs[k]` on an fs binding), `.call` / `.apply` / `.bind`, or the function
 * handed on as a value. A child_process function (resolved through its import, aliased or not, or a namespace / default / require
 * binding) whose command word is not a string literal is an unprovable tree delete too; one used as a value is as well.
 */
export function scanDeletes(fileName: string, text: string): DeleteCensus {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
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
    if (FS_MODULES.test(mod)) { if (imported === null) fsNs.add(local); else if (FS_DELETES.has(imported)) deleteFns.set(local, imported); }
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
      if (recursiveOption(call.arguments[1]) === "yes") add(call, call.arguments[0], call.arguments[0] ? provableTarget(call.arguments[0]) : false);
      else if (call.arguments[1]) forcedSingle++;
    } else add(call, call.arguments[0], call.arguments[0] ? provableTarget(call.arguments[0]) : false); // rimraf / trash / del
  };
  /** The command word as a literal (CoS ruling 2, narrowed 17:46Z): a string literal; process.execPath (node, never a delete); or a name
   *  whose only value anywhere is one string literal (traced fail closed by valuesOf). Null for anything else. */
  const commandWord = (e: ts.Expression | undefined): string | null => {
    const x = e ? bare(e) : undefined;
    if (!x) return null;
    if (ts.isStringLiteral(x) || ts.isNoSubstitutionTemplateLiteral(x)) return x.text;
    if (ts.isPropertyAccessExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === "process" && x.name.text === "execPath") return "node";
    if (ts.isIdentifier(x)) {
      const scope = declaringScope(x, x.text);
      const values = scope ? valuesOf(scope, x.text) : null;
      const only = values && values.length === 1 ? bare(values[0]!) : undefined;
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
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && (n.expression.text === "eval" || n.expression.text === "Function")) dynamicCode++;
    if (ts.isNewExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "Function") dynamicCode++;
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
