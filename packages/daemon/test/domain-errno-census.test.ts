// workspaces-ca02.7: the domain errno census, by syntax rather than by text. It counts only real reads of a platform error code
// in domain code: an errno name in code (a string or template literal, an identifier such as an object key or constants.errno.X),
// a NodeJS.ErrnoException type, a Node fs Stats/BigIntStats/Dirent type, and a `code` read off a foreign error that no domain
// `instanceof` has narrowed. It does not count comments, errno words inside message text, or a code read once `instanceof` a
// domain error class has narrowed it (a domain code). Errno names are the platform's own (os.constants.errno) plus Node's ERR_
// codes, never a hand list.
//
// workspaces-ca02.10: a foreign error is a caught error, an alias of one (through a conditional, `??`, `||`, or a later `let` assignment), a parameter that may hold one (an `unknown`, `any`,
// built-in Error or `{ code?: string }` shape, or the error an untyped rejection handler or error-first callback is given), or an `error`/`err`/`cause` field. A code
// is read by property or element access (literal, template or const key), Reflect.get, or destructuring (declaration, catch
// clause, parameter, nested, assignment). Only a domain error class narrows: `instanceof Error` and the other built-in error
// classes do not, since a Node errno error is an Error. Bindings resolve through the TypeScript checker, so shadowing is honoured.
// The domain holds 0 reads, and the last test keeps it there. Threat line (workspaces-ca02.10): ordinary domain code in these
// forms; deliberate obfuscation (runtime-built property names, eval) is out of scope.
import { readdirSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { must } from "./helpers/must.js";

type ReadKind = "errno-literal" | "errno-name" | "errno-type" | "fs-type" | "error-code-read";
interface ErrnoRead { readonly path: string; readonly line: number; readonly kind: ReadKind; readonly text: string }
interface SourceText { readonly path: string; readonly text: string }

const ERRNO_NAMES = Object.keys(constants.errno);
const ERRNO_NAME = new RegExp(`^(${ERRNO_NAMES.join("|")}|ERR_[A-Z0-9_]+)$`);
const NODE_TYPES: ReadonlyMap<string, ReadKind> = new Map([["ErrnoException", "errno-type"], ["Stats", "fs-type"], ["BigIntStats", "fs-type"], ["Dirent", "fs-type"]]);
/** The runtime's own error classes, read from the global object: an instanceof check on one of them proves nothing about a code. */
const BUILTIN_ERRORS: ReadonlySet<string> = new Set(Object.getOwnPropertyNames(globalThis).filter((n) => n.endsWith("Error") && typeof Reflect.get(globalThis, n) === "function"));
/** Fields that carry an error on a result or another error. */
const ERROR_FIELDS: ReadonlySet<string> = new Set(["error", "err", "cause"]);
const EQUALITY: readonly ts.SyntaxKind[] = [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken];

function unwrap(node: ts.Expression): ts.Expression {
  let e = node;
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isTypeAssertionExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
  return e;
}

/** The class an `instanceof` names, when it is a domain class (not one of the runtime's error classes). */
function domainClass(right: ts.Expression): boolean {
  const r = unwrap(right);
  const name = ts.isIdentifier(r) ? r.text : ts.isPropertyAccessExpression(r) ? r.name.text : null;
  return name !== null && !BUILTIN_ERRORS.has(name);
}

/** True when `condition` being true proves `target` is an instance of a domain class (`target instanceof C`, through && and ||). */
function provesInstance(condition: ts.Expression, target: string): boolean {
  const c = unwrap(condition);
  if (!ts.isBinaryExpression(c)) return false;
  const op = c.operatorToken.kind;
  if (op === ts.SyntaxKind.InstanceOfKeyword) return unwrap(c.left).getText() === target && domainClass(c.right);
  if (op === ts.SyntaxKind.AmpersandAmpersandToken) return provesInstance(c.left, target) || provesInstance(c.right, target);
  if (op === ts.SyntaxKind.BarBarToken) return provesInstance(c.left, target) && provesInstance(c.right, target);
  return false;
}

/** True when `condition` being false proves `target` is an instance (`!(target instanceof C)`, alone or as a || disjunct). */
function provesInstanceWhenFalse(condition: ts.Expression, target: string): boolean {
  const c = unwrap(condition);
  if (ts.isPrefixUnaryExpression(c) && c.operator === ts.SyntaxKind.ExclamationToken) return provesInstance(c.operand, target);
  if (ts.isBinaryExpression(c) && c.operatorToken.kind === ts.SyntaxKind.BarBarToken) return provesInstanceWhenFalse(c.left, target) || provesInstanceWhenFalse(c.right, target);
  return false;
}

function exits(statement: ts.Statement): boolean {
  if (ts.isThrowStatement(statement) || ts.isReturnStatement(statement) || ts.isContinueStatement(statement) || ts.isBreakStatement(statement)) return true;
  if (ts.isBlock(statement)) { const last = statement.statements.at(-1); return last !== undefined && exits(last); }
  return false;
}

/** Whether a read at `node` is reached only after an `instanceof` of a domain class has narrowed `target`. */
function narrowed(node: ts.Node, target: string): boolean {
  let child: ts.Node = node;
  for (let at = node.parent; !ts.isSourceFile(at) && !ts.isFunctionLike(child); child = at, at = at.parent) {
    if (ts.isIfStatement(at) && child === at.thenStatement && provesInstance(at.expression, target)) return true;
    if (ts.isConditionalExpression(at) && child === at.whenTrue && provesInstance(at.condition, target)) return true;
    if (ts.isBinaryExpression(at) && child === at.right) {
      if (at.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && provesInstance(at.left, target)) return true;
      if (at.operatorToken.kind === ts.SyntaxKind.BarBarToken && provesInstanceWhenFalse(at.left, target)) return true;
    }
    if (ts.isBlock(at)) {
      for (const earlier of at.statements) {
        if (earlier === child) break;
        if (ts.isIfStatement(earlier) && exits(earlier.thenStatement) && provesInstanceWhenFalse(earlier.expression, target)) return true;
      }
    }
  }
  return false;
}

/** A type that may describe a platform error: unknown, any, a runtime error class, ErrnoException, or ErrnoException's own shape (an optional string `code`). */
function foreignErrorType(type: ts.TypeNode | undefined): boolean {
  if (type === undefined) return false;
  if (type.kind === ts.SyntaxKind.UnknownKeyword || type.kind === ts.SyntaxKind.AnyKeyword) return true;
  if (ts.isTypeReferenceNode(type)) { const name = ts.isIdentifier(type.typeName) ? type.typeName.text : type.typeName.right.text; return BUILTIN_ERRORS.has(name) || name === "ErrnoException"; }
  if (ts.isTypeLiteralNode(type)) {
    return type.members.some((m) => ts.isPropertySignature(m) && m.name.getText() === "code" && m.questionToken !== undefined && m.type !== undefined
      && [ts.SyntaxKind.StringKeyword, ts.SyntaxKind.UnknownKeyword, ts.SyntaxKind.AnyKeyword].includes(m.type.kind));
  }
  if (ts.isUnionTypeNode(type) || ts.isIntersectionTypeNode(type)) return type.types.some(foreignErrorType);
  return false;
}

/** Whether a function is handed an error by its caller: a promise's rejection handler. */
function rejectionHandler(fn: ts.Node): boolean {
  const call = fn.parent;
  if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return false;
  const method = call.expression.name.text;
  return (method === "catch" && call.arguments[0] === fn) || (method === "then" && call.arguments[1] === fn);
}

/** Whether a function is a Node error-first callback: the last argument of a call that has others before it. */
function errorFirstCallback(fn: ts.Node): boolean {
  const call = fn.parent;
  return ts.isCallExpression(call) && call.arguments.length >= 2 && call.arguments.at(-1) === fn;
}

/** A parameter that may hold a platform error: one typed as a foreign error, or the error an untyped handler is given. */
function errorParameter(p: ts.ParameterDeclaration): boolean {
  if (p.type !== undefined) return foreignErrorType(p.type);
  return rejectionHandler(p.parent) || (errorFirstCallback(p.parent) && p.parent.parameters[0] === p);
}

class Census {
  readonly reads: ErrnoRead[] = [];
  private readonly checker: ts.TypeChecker;
  constructor(checker: ts.TypeChecker) { this.checker = checker; }

  private declarationOf(id: ts.Identifier): ts.Declaration | undefined {
    return this.checker.getSymbolAtLocation(id)?.declarations?.[0];
  }

  /** Every value assigned (`x = value`) to the variable `decl` declares, anywhere in its file. */
  private assignedTo(decl: ts.VariableDeclaration): ts.Expression[] {
    if (!(decl.parent.flags & ts.NodeFlags.Let) || !ts.isIdentifier(decl.name)) return [];
    const values: ts.Expression[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const target = unwrap(node.left);
        if (ts.isIdentifier(target) && this.declarationOf(target) === decl) values.push(node.right);
      }
      ts.forEachChild(node, visit);
    };
    visit(decl.getSourceFile());
    return values;
  }

  /** Whether `expr` may hold a platform error. */
  private foreign(expr: ts.Expression, depth = 0): boolean {
    if (depth > 8) return false;
    const e = unwrap(expr);
    if ((ts.isPropertyAccessExpression(e) && ERROR_FIELDS.has(e.name.text)) || (ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression) && ERROR_FIELDS.has(e.argumentExpression.text))) return true;
    // A conditional, `??` or `||` holds whichever operand it picks (hc-core-watch :75, verify-sec F1).
    if (ts.isConditionalExpression(e)) return this.foreign(e.whenTrue, depth + 1) || this.foreign(e.whenFalse, depth + 1);
    if (ts.isBinaryExpression(e) && (e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || e.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
      return this.foreign(e.left, depth + 1) || this.foreign(e.right, depth + 1);
    }
    if (!ts.isIdentifier(e)) return false;
    const decl = this.declarationOf(e);
    if (decl === undefined) return false;
    if (ts.isVariableDeclaration(decl)) {
      if (ts.isCatchClause(decl.parent)) return true;
      if (decl.initializer !== undefined && this.foreign(decl.initializer, depth + 1)) return true;
      // A `let` holds whatever is later assigned to it (file-transfer :356, verify-sec F2).
      return this.assignedTo(decl).some((value) => this.foreign(value, depth + 1));
    }
    if (ts.isParameter(decl)) return errorParameter(decl);
    if (ts.isBindingElement(decl)) return decl.dotDotDotToken === undefined && ERROR_FIELDS.has((decl.propertyName ?? decl.name).getText());
    return false;
  }

  /** Whether the value a binding pattern destructures may hold a platform error. */
  private patternSource(pattern: ts.BindingPattern, depth: number): boolean {
    const owner = pattern.parent;
    if (ts.isVariableDeclaration(owner)) return ts.isCatchClause(owner.parent) || (owner.initializer !== undefined && this.foreign(owner.initializer, depth));
    if (ts.isParameter(owner)) return owner.type !== undefined ? foreignErrorType(owner.type) : rejectionHandler(owner.parent);
    if (ts.isBindingElement(owner)) return ERROR_FIELDS.has((owner.propertyName ?? owner.name).getText()) || this.patternSource(owner.parent, depth + 1);
    return false;
  }

  /** Whether a key expression names `code`: a string or template literal, or a const that holds one. */
  private namesCode(key: ts.Expression): boolean {
    const k = unwrap(key);
    if (ts.isStringLiteralLike(k)) return k.text === "code";
    if (!ts.isIdentifier(k)) return false;
    const decl = this.declarationOf(k);
    return decl !== undefined && ts.isVariableDeclaration(decl) && decl.initializer !== undefined && ts.isStringLiteralLike(unwrap(decl.initializer)) && this.namesCode(decl.initializer);
  }

  private add(file: ts.SourceFile, node: ts.Node, kind: ReadKind): void {
    this.reads.push({ path: file.fileName.slice(1), line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, kind, text: node.getText(file).slice(0, 80) });
  }

  /** A code read off `receiver` at `node`: counted unless the receiver is not foreign, a domain instanceof narrowed it, or it is compared with a domain code. */
  private codeRead(file: ts.SourceFile, node: ts.Node, receiver: ts.Expression): void {
    if (!this.foreign(receiver) || narrowed(node, unwrap(receiver).getText())) return;
    const parent = node.parent;
    if (ts.isBinaryExpression(parent) && EQUALITY.includes(parent.operatorToken.kind)) {
      const other = parent.left === node ? parent.right : parent.left;
      if (ts.isStringLiteralLike(other) && !ERRNO_NAME.test(other.text)) return; // compared with a domain code, not an errno
    }
    this.add(file, node, "error-code-read");
  }

  /** A `code` destructured by a binding pattern element, counted when the pattern's source may hold a platform error. */
  private bindingRead(file: ts.SourceFile, element: ts.BindingElement): void {
    if ((element.propertyName ?? element.name).getText() !== "code" || !this.patternSource(element.parent, 0)) return;
    this.add(file, element, "error-code-read");
  }

  scan(file: ts.SourceFile): void {
    const visit = (node: ts.Node): void => {
      if (ts.isStringLiteralLike(node) && ERRNO_NAME.test(node.text)) this.add(file, node, "errno-literal");
      else if (ts.isIdentifier(node)) {
        const kind = NODE_TYPES.get(node.text);
        if (kind !== undefined) this.add(file, node, kind);
        else if (ERRNO_NAMES.includes(node.text)) this.add(file, node, "errno-name");
      }
      if (ts.isPropertyAccessExpression(node) && node.name.text === "code") this.codeRead(file, node, node.expression);
      if (ts.isElementAccessExpression(node) && this.namesCode(node.argumentExpression)) this.codeRead(file, node, node.expression);
      if (ts.isCallExpression(node) && node.expression.getText() === "Reflect.get" && node.arguments.length >= 2 && this.namesCode(must(node.arguments[1]))) this.codeRead(file, node, must(node.arguments[0]));
      if (ts.isBindingElement(node)) this.bindingRead(file, node);
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isObjectLiteralExpression(unwrap(node.left))) {
        const pattern = unwrap(node.left);
        if (ts.isObjectLiteralExpression(pattern) && pattern.properties.some((p) => (ts.isShorthandPropertyAssignment(p) || ts.isPropertyAssignment(p)) && p.name.getText() === "code")) this.codeRead(file, node, node.right);
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }

}

function errnoReads(sources: readonly SourceText[]): ErrnoRead[] {
  const byPath = new Map(sources.map((s) => [`/${s.path}`, s.text]));
  const options: ts.CompilerOptions = { noLib: true, noResolve: true, types: [], target: ts.ScriptTarget.Latest };
  const host = ts.createCompilerHost(options);
  host.getSourceFile = (name, version) => { const text = byPath.get(name); return text === undefined ? undefined : ts.createSourceFile(name, text, version, true); };
  host.fileExists = (name) => byPath.has(name);
  host.readFile = (name) => byPath.get(name);
  host.getCurrentDirectory = () => "/";
  const program = ts.createProgram([...byPath.keys()], options, host);
  const census = new Census(program.getTypeChecker());
  for (const name of byPath.keys()) { const file = program.getSourceFile(name); if (file !== undefined) census.scan(file); }
  return census.reads;
}

const at = (text: string) => errnoReads([{ path: "fixture.ts", text }]).map((r) => `${String(r.line)}:${r.kind}`);
const inCatch = (body: string) => `function f() {\n  try { g(); } catch (e) { ${body} }\n}`;

describe("the domain errno census counts real reads (fixtures)", () => {
  it.each<[string, string, string[]]>([
    ["an errno compared with a detail string (rigspec-preflight :651, ca02.8's census miss)",
      `function f(detail: string) {\n  if (detail === "ENOENT" || detail.includes("x")) return 1;\n}`, ["2:errno-literal"]],
    ["a caught error's code read through a cast, then compared (host-readiness :220/:221, ca02.8's census miss)",
      `async function f() {\n  try { await g(); } catch (err) {\n    const code = (err as { code?: unknown }).code;\n    if (code === "ENOENT") return 1;\n  }\n}`,
      ["3:error-code-read", "4:errno-literal"]],
    ["a caught error's code forwarded with no errno literal (vendored-file-guard :133)",
      `function f() {\n  try { g(); } catch (error) {\n    const code = (error as { code?: string })?.code;\n    throw new Unavailable(code);\n  }\n}`,
      ["3:error-code-read"]],
    ["a caught code read by element access and by destructuring",
      `function f() {\n  try { g(); } catch (e) { return e["code"]; }\n  try { g(); } catch (e) { const { code } = e; return code; }\n}`,
      ["2:error-code-read", "3:error-code-read"]],
    ["a caught error's code compared directly with an errno",
      `function f() {\n  try { g(); } catch (e) { if ((e as { code?: string }).code === "EACCES") throw e; }\n}`, ["2:error-code-read", "2:errno-literal"]],
    ["a NodeJS.ErrnoException type", `function f(e: NodeJS.ErrnoException) {\n  return e.message;\n}`, ["1:errno-type"]],
    ["a Node fs Stats type, bare and qualified", `function f(s: Stats, t: fs.Stats, d: Dirent) {\n  return [s, t, d];\n}`,
      ["1:fs-type", "1:fs-type", "1:fs-type"]],
    ["a Node ERR_ code", `const big = (code: string) => code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";`, ["1:errno-literal"]],
    // ca02.10: errno names from the platform list beyond ENOENT/EACCES (verify-sec M3), and in a template literal (M15).
    ["an errno outside the common pair, from the platform's list", `const gone = (c: string) => c === "EHOSTUNREACH" || c === "ENOTEMPTY";`, ["1:errno-literal", "1:errno-literal"]],
    ["an errno named in a template literal with no substitution", "const busy = (c: string) => c === `EBUSY`;", ["1:errno-literal"]],
    ["an errno named as an object key and through os.constants.errno", `const m = { ENOENT: "absent" };\nconst x = constants.errno.EACCES;`, ["1:errno-name", "2:errno-name"]],
  ])("counts %s", (_what, text, expected) => {
    expect(at(text)).toEqual(expected);
  });

  // workspaces-ca02.10 (verify-sec's ca02.7 review): each form a code can be read in. Each row fails if the detector is blind to the form.
  it.each<[string, string, string[]]>([
    ["an alias of the caught error", inCatch("const err = e as { code?: string }; return err.code;"), ["2:error-code-read"]],
    ["an alias of an alias", inCatch("const a = e; const b = a; return (b as { code?: string }).code;"), ["2:error-code-read"]],
    // verify-sec F1/F2: an alias through a conditional (hc-core-watch :75), `??` or `||`, and a `let` a caught error is assigned to (file-transfer :356).
    ["an alias through a conditional", `function f(err: unknown) {\n  const cause = err instanceof HcUnavailableError ? err.cause : err;\n  return (cause as { code?: string }).code;\n}`,
      ["3:error-code-read"]],
    ["a conditional whose true arm is the error", inCatch("const x = flag ? e : fallback; return (x as { code?: string }).code;"), ["2:error-code-read"]],
    ["a conditional whose false arm is the error", inCatch("const x = flag ? fallback : e; return (x as { code?: string }).code;"), ["2:error-code-read"]],
    ["an alias through ?? (right)", inCatch("const x = fallback ?? e; return (x as { code?: string }).code;"), ["2:error-code-read"]],
    ["an alias through ?? (left)", inCatch("const x = e ?? fallback; return (x as { code?: string }).code;"), ["2:error-code-read"]],
    ["an alias through || (right)", inCatch("const x = fallback || e; return (x as { code?: string }).code;"), ["2:error-code-read"]],
    ["an alias through || (left)", inCatch("const x = e || fallback; return (x as { code?: string }).code;"), ["2:error-code-read"]],
    ["a let a caught error is assigned to", `function f() {\n  let failed: unknown = null;\n  try { g(); } catch (err) { failed = err; }\n  return (failed as { code?: string }).code;\n}`,
      ["4:error-code-read"]],
    ["a helper's unknown parameter", `export function codeOf(err: unknown) {\n  return (err as { code?: string }).code;\n}`, ["2:error-code-read"]],
    ["a helper's parameter typed as the runtime's Error", `function codeOf(err: Error) {\n  return (err as { code?: string }).code;\n}`, ["2:error-code-read"]],
    ["a helper's parameter typed as ErrnoException's { code?: string } shape", `function codeOf(err: { code?: string; message: string }) {\n  return err.code;\n}`, ["2:error-code-read"]],
    ["an error field on a port result", `function f(r: { error?: { code?: string } }) {\n  return r.error?.code;\n}`, ["2:error-code-read"]],
    ["an error field destructured from a port result", `function f(r: Result) {\n  const { error } = r;\n  return error?.code;\n}`, ["3:error-code-read"]],
    ["an error's cause", `function f(r: Result) {\n  return r.failure.cause.code;\n}`, ["2:error-code-read"]],
    ["catch-clause destructuring", `function f() {\n  try { g(); } catch ({ code }) { return code; }\n}`, ["2:error-code-read"]],
    ["catch-clause destructuring, renamed", `function f() {\n  try { g(); } catch ({ code: c }) { return c; }\n}`, ["2:error-code-read"]],
    ["a promise's .catch callback", `p.catch((x) => (x as { code?: string }).code);`, ["1:error-code-read"]],
    ["a promise's rejection handler in .then", `p.then(ok, (x) => (x as { code?: string }).code);`, ["1:error-code-read"]],
    ["a .catch callback that destructures its error", `p.catch(({ code }) => code);`, ["1:error-code-read"]],
    ["a .then rejection handler that destructures its error", `p.then(ok, ({ code }) => code);`, ["1:error-code-read"]],
    ["an fs-style callback's err", `readFile(p, (err) => { if (err) report(err.code); });`, ["1:error-code-read"]],
    ["element access by a template literal", inCatch("return (e as { code?: string })[`code`];"), ["2:error-code-read"]],
    ["element access by a const key", inCatch("const k = \"code\"; return (e as { code?: string })[k];"), ["2:error-code-read"]],
    ["Reflect.get", inCatch("return Reflect.get(e as object, \"code\");"), ["2:error-code-read"]],
    ["nested destructuring", inCatch("const { inner: { code } } = e as { inner: { code?: string } }; return code;"), ["2:error-code-read"]],
    ["nested destructuring through a cause field of a domain value", `function f(r: Result) {\n  const { cause: { code } } = r;\n  return code;\n}`, ["2:error-code-read"]],
    ["assignment destructuring", `function f() {\n  let code; try { g(); } catch (e) { ({ code } = e as { code?: string }); } return code;\n}`, ["2:error-code-read"]],
    ["destructuring in a { code: string } parameter", `const f = ({ code }: { code?: string }) => code;`, ["1:error-code-read"]],
    ["instanceof Error, which a Node errno error passes (N1)", inCatch("if (e instanceof Error) return (e as { code?: string }).code;"), ["2:error-code-read"]],
    ["an instanceof Error ternary (native-process-lineage :14's shape)", inCatch("return e instanceof Error ? (e as { code?: string }).code : \"\";"), ["2:error-code-read"]],
    ["instanceof TypeError by itself", inCatch("return e instanceof TypeError ? (e as { code?: string }).code : \"\";"), ["2:error-code-read"]],
    ["instanceof TypeError || instanceof Error", inCatch("return e instanceof TypeError || e instanceof Error ? (e as { code?: string }).code : \"\";"), ["2:error-code-read"]],
  ])("counts a code read through %s", (_what, text, expected) => {
    expect(at(text)).toEqual(expected);
  });

  it.each<[string, string]>([
    ["a line comment and a block comment naming errnos and fs types", `// ENOENT means absent; an fs.Stats is never read here\n/* EACCES, Dirent */\nconst a = 1;`],
    ["a doc comment stating an errno contract (rigspec-preflight :20; prose is reviewed by hand, ca02.8)", `/** Throws as exec does; \`code: "ENOENT"\` when not found. */\nexport type Probe = () => Promise<string>;`],
    ["an errno word inside message text", "const m = \"open failed: ENOENT\";\nconst t = `stat ${m} EACCES`;"],
    ["a caught code compared, through a cast, with a domain code", `function f() {\n  try { g(); } catch (error) { if ((error as { code?: string }).code !== "qitem_not_leg1_parked") throw error; }\n}`],
    ["upper-case words that are not errno names", `const words = ["END", "ENV", "EXCLUSIONS", "EOF"];`],
    // ca02.10: the receiver decides, so a domain value's code is not a platform error's.
    ["a domain value's code", `function f(seat: SeatRecord) {\n  return seat.code;\n}`],
    ["a parameter shadowing the caught name inside a callback", inCatch("list.map((e: { code: \"x\" }) => e.code); throw e;")],
    ["a domain-typed parameter named err", `function f(err: QueueError) {\n  return err.code;\n}`],
    ["a destructured code from a domain value", `function f(r: Row) {\n  const { code } = r;\n  return code;\n}`],
    ["an untyped callback parameter that is not an error", `rows.map((row) => row.code);`],
    ["an untyped callback parameter named error over domain values (profile-resolver :256)", "errors.map((error) => `${error.code}: ${error.message}`);"],
    ["a domain result shape with a required code (seat-handover-service :882)", `function f(failure: { code: string; message: string }) {\n  return failure.code;\n}`],
    ["a rest element named error (seat-lifecycle-service :1625)", `const refusal = ({ note, ...error }: SeatRefusal) => error.code;`],
    ["an untyped error-first parameter that is not the first", `run(p, (data, err) => err.code);`],
    ["a conditional between domain values", `function f(a: Row, b: Row, pick: boolean) {\n  const r = pick ? a : b;\n  return r.code;\n}`],
    ["a let only ever assigned domain values", `function f(a: Row, b: Row) {\n  let r = a;\n  r = b;\n  return r.code;\n}`],
    ["another function's let of the same name as one a caught error is assigned to",
      `function f() {\n  let failed: unknown = null;\n  try { g(); } catch (err) { failed = err; }\n}\nfunction h(r: Row) {\n  let failed: Row = r;\n  return failed.code;\n}`],
  ])("does not count %s", (_what, text) => {
    expect(at(text)).toEqual([]);
  });

  it.each<[string, string]>([
    ["the right side of && after an instanceof", "if (e instanceof QueueError && report(e.code)) return; throw e;"],
    ["after an early exit on a negated instanceof", "if (!(e instanceof OutboxError)) throw e; return e.code;"],
    ["the true arm of a ternary on instanceof || instanceof", "const c = e instanceof AError || e instanceof BError ? e.code : null; return c;"],
    ["the right side of || after a negated instanceof", "if (!(e instanceof JError) || isMissing(e.code)) throw e;"],
    ["the then-branch of an instanceof, by element access", "if (e instanceof KError) { return e[\"code\"]; } throw e;"],
    ["after an early exit with an else branch", "if (!(e instanceof LError)) throw e; else log(e); return e.code;"],
    ["the then-branch of instanceof && another test", "if (e instanceof MError && flag) return e.code; throw e;"],
    ["after an early exit on a negated instanceof || another test", "if (!(e instanceof NError) || stale) throw e; return e.code;"],
    ["the true arm of a ternary, inside a template", "return e instanceof PError ? `${e.code}: ${e.message}` : String(e);"],
    ["a domain class reached through a namespace", "if (e instanceof errors.QueueError) return e.code; throw e;"],
  ])("does not count a caught code read once a domain instanceof narrows it: %s", (_what, body) => {
    expect(at(inCatch(body))).toEqual([]);
  });

  it.each<[string, string]>([
    ["an instanceof check on a different value", "  try { g(); } catch (e) { if (other instanceof QueueError) return (e as { code?: string }).code; }"],
    ["an instanceof that only one || branch proves", "  try { g(); } catch (e) { if (e instanceof QueueError || flag) return e.code; }"],
    ["a negated instanceof whose then-branch does not exit", "  try { g(); } catch (e) { if (!(e instanceof QueueError)) log(e); return e.code; }"],
    ["a domain instanceof || a built-in one", "  try { g(); } catch (e) { if (e instanceof QueueError || e instanceof Error) return e.code; }"],
  ])("does not treat as narrowed: %s", (_what, line) => {
    expect(at(`function f() {\n${line}\n}`)).toEqual(["2:error-code-read"]);
  });
});

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
function tree(dir: string): SourceText[] {
  return readdirSync(join(SRC, dir), { recursive: true, encoding: "utf8" })
    .filter((p) => p.endsWith(".ts") && !p.endsWith(".d.ts"))
    .map((p) => ({ path: relative(SRC, join(SRC, dir, p)), text: readFileSync(join(SRC, dir, p), "utf8") }));
}

function adapterTree(): SourceText[] {
  return tree("adapters");
}

function domainTree(): SourceText[] {
  return tree("domain");
}

describe("the domain errno census over the live tree", () => {
  it("includes every domain TypeScript file in the zero-read census", () => {
    const pending = [join(SRC, "domain")];
    const paths: string[] = [];
    while (pending.length > 0) {
      const directory = must(pending.pop());
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        const name = join(directory, entry.name);
        if (entry.isDirectory()) pending.push(name);
        else if (entry.isFile() && name.endsWith(".ts") && !name.endsWith(".d.ts")) paths.push(relative(SRC, name));
      }
    }
    expect(paths.length).toBeGreaterThan(0);
    expect(domainTree().map((source) => source.path).sort()).toEqual(paths.sort());
  });

  it("keeps the positive-control population entirely within adapters", () => {
    const adapters = adapterTree();
    expect(adapters.length).toBeGreaterThan(0);
    expect(adapters.every((source) => source.path.startsWith("adapters/"))).toBe(true);
  });

  it("positive control: the same census finds the node adapters' errno mappings", () => {
    const adapters = adapterTree();
    expect(adapters.length).toBeGreaterThan(0);
    const reads = errnoReads(adapters);
    expect(reads.some((r) => r.kind === "errno-literal" && r.text === "\"ENOENT\"")).toBe(true);
    expect(reads.some((r) => r.kind === "error-code-read")).toBe(true);
  });

  it("reports every domain errno read with the population it scanned", () => {
    const domain = domainTree();
    expect(domain.length).toBeGreaterThan(0);
    const reads = errnoReads(domain);
    const files = new Set(reads.map((r) => r.path)).size;
    const lines = new Set(reads.map((r) => `${r.path}:${String(r.line)}`)).size;
    console.log(`[ca02] domain errno census: ${String(lines)} lines (${String(reads.length)} reads) in ${String(files)} of ${String(domain.length)} domain files\n`
      + reads.map((r) => `  ${r.path}:${String(r.line)} ${r.kind} ${r.text}`).join("\n"));
    expect(reads.every((r) => r.path.startsWith("domain/"))).toBe(true);
  });

  it("the domain holds 0 errno reads: a platform error code is mapped by an adapter, never read in the domain", () => {
    const reads = errnoReads(domainTree());
    expect(reads.map((r) => `${r.path}:${String(r.line)} ${r.kind} ${r.text}`)).toEqual([]);
  });
});
