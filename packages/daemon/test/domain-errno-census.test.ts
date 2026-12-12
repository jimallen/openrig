// workspaces-ca02.7: the domain errno census, by syntax rather than by text. It counts only real reads of a platform error code
// in domain code: an errno name as a string literal in code, a NodeJS.ErrnoException type, a Node fs Stats/BigIntStats/Dirent
// type, and a `code` read off a caught error that no `instanceof` check has narrowed to a class with its own codes. It does not
// count comments, errno words inside message text, or a caught error's code once `instanceof` has narrowed it (a domain code).
// Errno names are the platform's own (os.constants.errno) plus Node's ERR_ codes, never a hand list.
//
// There is no count gate yet: one would need a baseline, and the debt buckets stay at 0. The ca02 slices bring the count to 0,
// and the slice that does adds "0 domain errno reads" here (plan on the workspaces-ca02 bead). Until then the live census is
// printed with its population, and the instrument is pinned by the fixture rows and a live positive control below.
import { readdirSync, readFileSync } from "node:fs";
import { constants } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

type ReadKind = "errno-literal" | "errno-type" | "fs-type" | "caught-code-read";
interface ErrnoRead { readonly path: string; readonly line: number; readonly kind: ReadKind; readonly text: string }
interface SourceText { readonly path: string; readonly text: string }

const ERRNO_NAME = new RegExp(`^(${Object.keys(constants.errno).join("|")}|ERR_[A-Z0-9_]+)$`);
const NODE_TYPES: ReadonlyMap<string, ReadKind> = new Map([["ErrnoException", "errno-type"], ["Stats", "fs-type"], ["BigIntStats", "fs-type"], ["Dirent", "fs-type"]]);

function unwrap(node: ts.Expression): ts.Expression {
  let e = node;
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isTypeAssertionExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e)) e = e.expression;
  return e;
}

/** True when `condition` being true proves `name` is an instance of some class (`name instanceof C`, through && and ||). */
function provesInstance(condition: ts.Expression, name: string): boolean {
  const c = unwrap(condition);
  if (!ts.isBinaryExpression(c)) return false;
  const op = c.operatorToken.kind;
  if (op === ts.SyntaxKind.InstanceOfKeyword) { const left = unwrap(c.left); return ts.isIdentifier(left) && left.text === name; }
  if (op === ts.SyntaxKind.AmpersandAmpersandToken) return provesInstance(c.left, name) || provesInstance(c.right, name);
  if (op === ts.SyntaxKind.BarBarToken) return provesInstance(c.left, name) && provesInstance(c.right, name);
  return false;
}

/** True when `condition` being false proves `name` is an instance (`!(name instanceof C)`, alone or as a || disjunct). */
function provesInstanceWhenFalse(condition: ts.Expression, name: string): boolean {
  const c = unwrap(condition);
  if (ts.isPrefixUnaryExpression(c) && c.operator === ts.SyntaxKind.ExclamationToken) return provesInstance(c.operand, name);
  if (ts.isBinaryExpression(c) && c.operatorToken.kind === ts.SyntaxKind.BarBarToken) return provesInstanceWhenFalse(c.left, name) || provesInstanceWhenFalse(c.right, name);
  return false;
}

function exits(statement: ts.Statement): boolean {
  if (ts.isThrowStatement(statement) || ts.isReturnStatement(statement) || ts.isContinueStatement(statement) || ts.isBreakStatement(statement)) return true;
  if (ts.isBlock(statement)) { const last = statement.statements.at(-1); return last !== undefined && exits(last); }
  return false;
}

/** Whether a read of `name` at `node`, inside `clause`, is reached only after an `instanceof` check has narrowed it. */
function narrowed(node: ts.Node, name: string, clause: ts.CatchClause): boolean {
  let child: ts.Node = node;
  for (let at = node.parent; at !== clause; child = at, at = at.parent) {
    if (ts.isIfStatement(at) && child === at.thenStatement && provesInstance(at.expression, name)) return true;
    if (ts.isConditionalExpression(at) && child === at.whenTrue && provesInstance(at.condition, name)) return true;
    if (ts.isBinaryExpression(at) && child === at.right) {
      if (at.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && provesInstance(at.left, name)) return true;
      if (at.operatorToken.kind === ts.SyntaxKind.BarBarToken && provesInstanceWhenFalse(at.left, name)) return true;
    }
    if (ts.isBlock(at)) {
      for (const earlier of at.statements) {
        if (earlier === child) break;
        if (ts.isIfStatement(earlier) && exits(earlier.thenStatement) && provesInstanceWhenFalse(earlier.expression, name)) return true;
      }
    }
  }
  return false;
}

/** The catch clause that binds `receiver` (through parens, casts and !), or null when it is not a caught error. */
function catchBinding(receiver: ts.Expression): { name: string; clause: ts.CatchClause } | null {
  const e = unwrap(receiver);
  if (!ts.isIdentifier(e)) return null;
  for (let at: ts.Node | undefined = e.parent; at; at = at.parent) {
    if (ts.isCatchClause(at) && at.variableDeclaration && ts.isIdentifier(at.variableDeclaration.name) && at.variableDeclaration.name.text === e.text) return { name: e.text, clause: at };
  }
  return null;
}

function errnoReads(sources: readonly SourceText[]): ErrnoRead[] {
  const reads: ErrnoRead[] = [];
  for (const { path, text } of sources) {
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
    const add = (node: ts.Node, kind: ReadKind) => reads.push({ path, line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, kind, text: node.getText(file).slice(0, 80) });
    const caughtCode = (node: ts.Node, receiver: ts.Expression) => {
      const bound = catchBinding(receiver);
      if (bound === null || narrowed(node, bound.name, bound.clause)) return;
      const parent = node.parent;
      if (ts.isBinaryExpression(parent) && [ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken].includes(parent.operatorToken.kind)) {
        const other = parent.left === node ? parent.right : parent.left;
        if (ts.isStringLiteral(other) && !ERRNO_NAME.test(other.text)) return; // compared with a domain code, not an errno
      }
      add(node, "caught-code-read");
    };
    const visit = (node: ts.Node): void => {
      if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) && ERRNO_NAME.test(node.text)) add(node, "errno-literal");
      else if (ts.isIdentifier(node)) { const kind = NODE_TYPES.get(node.text); if (kind !== undefined) add(node, kind); }
      if (ts.isPropertyAccessExpression(node) && node.name.text === "code") caughtCode(node, node.expression);
      if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) && node.argumentExpression.text === "code") caughtCode(node, node.expression);
      if (ts.isVariableDeclaration(node) && node.initializer && ts.isObjectBindingPattern(node.name)
        && node.name.elements.some((b) => (b.propertyName ?? b.name).getText(file) === "code")) caughtCode(node, node.initializer);
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
  return reads;
}

const at = (text: string) => errnoReads([{ path: "fixture.ts", text }]).map((r) => `${r.line}:${r.kind}`);

describe("the domain errno census counts real reads (fixtures)", () => {
  it.each<[string, string, string[]]>([
    ["an errno compared with a detail string (rigspec-preflight :651, ca02.8's census miss)",
      `function f(detail: string) {\n  if (detail === "ENOENT" || detail.includes("x")) return 1;\n}`, ["2:errno-literal"]],
    ["a caught error's code read through a cast, then compared (host-readiness :220/:221, ca02.8's census miss)",
      `async function f() {\n  try { await g(); } catch (err) {\n    const code = (err as { code?: unknown }).code;\n    if (code === "ENOENT") return 1;\n  }\n}`,
      ["3:caught-code-read", "4:errno-literal"]],
    ["a caught error's code forwarded with no errno literal (vendored-file-guard :133)",
      `function f() {\n  try { g(); } catch (error) {\n    const code = (error as { code?: string })?.code;\n    throw new Unavailable(code);\n  }\n}`,
      ["3:caught-code-read"]],
    ["a caught code read by element access and by destructuring",
      `function f() {\n  try { g(); } catch (e) { return e["code"]; }\n  try { g(); } catch (e) { const { code } = e; return code; }\n}`,
      ["2:caught-code-read", "3:caught-code-read"]],
    ["a caught error's code compared directly with an errno",
      `function f() {\n  try { g(); } catch (e) { if ((e as { code?: string }).code === "EACCES") throw e; }\n}`, ["2:caught-code-read", "2:errno-literal"]],
    ["a NodeJS.ErrnoException type", `function f(e: NodeJS.ErrnoException) {\n  return e.message;\n}`, ["1:errno-type"]],
    ["a Node fs Stats type, bare and qualified", `function f(s: Stats, t: fs.Stats, d: Dirent) {\n  return [s, t, d];\n}`,
      ["1:fs-type", "1:fs-type", "1:fs-type"]],
    ["a Node ERR_ code", `const big = (code: string) => code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";`, ["1:errno-literal"]],
  ])("counts %s", (_what, text, expected) => {
    expect(at(text)).toEqual(expected);
  });

  it.each<[string, string]>([
    ["a line comment and a block comment naming errnos and fs types", `// ENOENT means absent; an fs.Stats is never read here\n/* EACCES, Dirent */\nconst a = 1;`],
    ["a doc comment stating an errno contract (rigspec-preflight :20; prose is reviewed by hand, ca02.8)", `/** Throws as exec does; \`code: "ENOENT"\` when not found. */\nexport type Probe = () => Promise<string>;`],
    ["an errno word inside message text", "const m = \"open failed: ENOENT\";\nconst t = `stat ${m} EACCES`;"],
    ["a caught code compared, through a cast, with a domain code", `function f() {\n  try { g(); } catch (error) { if ((error as { code?: string }).code !== "qitem_not_leg1_parked") throw error; }\n}`],
    ["upper-case words that are not errno names", `const words = ["END", "ENV", "EXCLUSIONS", "EOF"];`],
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
  ])("does not count a caught code read once instanceof narrows it: %s", (_what, body) => {
    expect(at(`function f() {\n  try { g(); } catch (e) { ${body} }\n}`)).toEqual([]);
  });

  it.each<[string, string]>([
    ["an instanceof check on a different value", "  try { g(); } catch (e) { if (other instanceof QueueError) return (e as { code?: string }).code; }"],
    ["an instanceof that only one || branch proves", "  try { g(); } catch (e) { if (e instanceof QueueError || flag) return e.code; }"],
    ["a negated instanceof whose then-branch does not exit", "  try { g(); } catch (e) { if (!(e instanceof QueueError)) log(e); return e.code; }"],
  ])("does not treat as narrowed: %s", (_what, line) => {
    expect(at(`function f() {\n${line}\n}`)).toEqual(["2:caught-code-read"]);
  });
});

const SRC = fileURLToPath(new URL("../src/", import.meta.url));
function tree(dir: string): SourceText[] {
  return readdirSync(join(SRC, dir), { recursive: true, encoding: "utf8" })
    .filter((p) => p.endsWith(".ts") && !p.endsWith(".d.ts"))
    .map((p) => ({ path: relative(SRC, join(SRC, dir, p)), text: readFileSync(join(SRC, dir, p), "utf8") }));
}

describe("the domain errno census over the live tree", () => {
  it("positive control: the same census finds the node adapters' errno mappings", () => {
    const adapters = tree("adapters");
    expect(adapters.length).toBeGreaterThan(0);
    const reads = errnoReads(adapters);
    expect(reads.some((r) => r.kind === "errno-literal" && r.text === "\"ENOENT\"")).toBe(true);
  });

  it("reports every domain errno read with the population it scanned", () => {
    const domain = tree("domain");
    expect(domain.length).toBeGreaterThan(0);
    const reads = errnoReads(domain);
    const files = new Set(reads.map((r) => r.path)).size;
    const lines = new Set(reads.map((r) => `${r.path}:${r.line}`)).size;
    console.log(`[ca02] domain errno census: ${lines} lines (${reads.length} reads) in ${files} of ${domain.length} domain files\n`
      + reads.map((r) => `  ${r.path}:${r.line} ${r.kind} ${r.text}`).join("\n"));
    expect(reads.every((r) => r.path.startsWith("domain/"))).toBe(true);
  });
});
