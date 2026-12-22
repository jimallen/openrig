/**
 * Static scan for credentials that leave the process the wrong way (workspaces-lxf5 R4): a token passed in a child
 * process's argv, which every local user reads in /proc/<pid>/cmdline and `ps`, or a token written to a file without
 * mode 0600.
 *
 * Parses with the TypeScript compiler API and flags by POSITION. A finding is one of:
 *  1. `argv-credential`       a call to an exec callee (exec/execSync/execFile/execFileSync/spawn/spawnSync/fork/execa/
 *                             execCommand/execArgvCommand, as a bare name or a property) whose arguments name a
 *                             credential: an identifier or a string matching CREDENTIAL_NAME anywhere inside them.
 *                             A RegExp's `.exec` (a receiver that is a regex literal, an ALL_CAPS constant, or a name
 *                             ending in re/regex/pattern) is not an exec callee.
 *  2. `argv-credential-flag`  a credential flag (`--token`, `--bearer`, `--auth-token`, `--api-key`, `--password`,
 *                             `--secret`, with or without `=value`, in any string piece: `"--token=" + v` counts) inside
 *                             an element of an array literal or an argument of push/unshift/concat. An exec call that
 *                             carries one is rule 1, since the flag's name matches CREDENTIAL_NAME.
 *  3. `credential-write-mode` an fs write (writeFileSync, writeFile, appendFileSync, appendFile, createWriteStream,
 *                             copyFileSync, and open/openSync with a write flag) whose path or data names a credential,
 *                             or that sits in a function whose name does, and whose remaining arguments carry no 0o600
 *                             (or 0o400) mode. `open`/`openSync` count only when imported from node:fs.
 *
 * Every rule-3 site that passes is still reported, as `credential-write-ok`, so the census can show it reaches the real
 * credential writers (the positive control on the population).
 *
 * Not caught, by construction: a credential under a name that does not match CREDENTIAL_NAME (`const k = token; spawn(x,
 * [k])`), an argv assembled in another function and passed in, a write through a port whose method is not an fs name, a
 * mode applied afterwards with chmod, and a file's mode widened by umask-free code elsewhere. Headers (`Authorization:
 * Bearer ${token}`) are not argv and are not flagged.
 */
import fs from "node:fs";
import path from "node:path";
import ts from "typescript";

export type CredentialExposureRule = "argv-credential" | "argv-credential-flag" | "credential-write-mode" | "credential-write-ok";
export interface CredentialExposureFinding { rule: CredentialExposureRule; file: string; line: number; text: string }
export interface CredentialExposureScan { files: number; execCalls: number; writeCalls: number; findings: CredentialExposureFinding[] }

export const CREDENTIAL_NAME: RegExp = /(token|bearer|secret|password|api_?key)/i;
const CREDENTIAL_FLAG = /(^|\s)--?(token|bearer|auth-token|api-key|apikey|password|secret)(=|\s|$)/i;
const SAFE_MODE = /\b0o[0-7]?[46]00\b|\b384\b|\b256\b/;

export const EXEC_CALLEES: ReadonlySet<string> = new Set([
  "exec", "execSync", "execFile", "execFileSync", "spawn", "spawnSync", "fork", "execa", "execCommand", "execArgvCommand",
]);
const WRITE_CALLEES: ReadonlySet<string> = new Set([
  "writeFileSync", "writeFile", "appendFileSync", "appendFile", "createWriteStream", "copyFileSync", "openSync", "open",
]);

function namesIn(node: ts.Node, acc: string[] = []): string[] {
  if (ts.isIdentifier(node)) acc.push(node.text);
  else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) acc.push(node.text);
  else if (ts.isTemplateExpression(node)) acc.push(node.head.text, ...node.templateSpans.map((s) => s.literal.text));
  node.forEachChild((child) => { namesIn(child, acc); });
  return acc;
}

/** Every string piece inside a node (literals, template heads and middles), so `"--token=" + v` is read as well as `"--token"`. */
function stringsIn(node: ts.Node, acc: string[] = []): string[] {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) acc.push(node.text);
  else if (ts.isTemplateExpression(node)) acc.push(node.head.text, ...node.templateSpans.map((s) => s.literal.text));
  node.forEachChild((child) => { stringsIn(child, acc); });
  return acc;
}
const hasCredentialFlag = (nodes: readonly ts.Node[]): boolean => nodes.some((n) => stringsIn(n).some((t) => CREDENTIAL_FLAG.test(t)));

function parentOf(n: ts.Node): ts.Node | undefined {
  return ts.isSourceFile(n) ? undefined : n.parent;
}

function enclosingFunctionName(node: ts.Node, sf: ts.SourceFile): string | null {
  for (let at: ts.Node | undefined = parentOf(node); at; at = parentOf(at)) {
    if ((ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at)) && at.name) return at.name.getText(sf);
    if ((ts.isArrowFunction(at) || ts.isFunctionExpression(at)) && ts.isVariableDeclaration(at.parent)) return at.parent.name.getText(sf);
  }
  return null;
}

export function scanCredentialExposure(fileName: string, source: string): { execCalls: number; writeCalls: number; findings: CredentialExposureFinding[] } {
  const kind = /\.(tsx|jsx)$/.test(fileName) ? ts.ScriptKind.TSX : /\.(c|m)?js$/.test(fileName) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const findings: CredentialExposureFinding[] = [];
  let execCalls = 0;
  let writeCalls = 0;
  const add = (rule: CredentialExposureRule, node: ts.Node): void => {
    findings.push({ rule, file: fileName, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, text: node.getText(sf).slice(0, 120).replace(/\s+/g, " ") });
  };

  // The names this file binds from node:fs, so a local `open` (a theme painter, a URL opener) is not read as fs.open.
  const fsBindings: Map<string, string> = new Map();
  const fsNamespaces: Set<string> = new Set(["fs", "fsp", "nodeFs"]);
  for (const statement of sf.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !statement.importClause) continue;
    if (!/^(node:)?fs(\/promises)?$/.test(statement.moduleSpecifier.text)) continue;
    const clause = statement.importClause;
    if (clause.name) fsNamespaces.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) fsNamespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) for (const el of bindings.elements) fsBindings.set(el.name.text, (el.propertyName ?? el.name).text);
  }

  const visit = (node: ts.Node): void => {
    if (ts.isArrayLiteralExpression(node) && hasCredentialFlag(node.elements)) add("argv-credential-flag", node);
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isProperty = ts.isPropertyAccessExpression(callee);
      const bare = ts.isIdentifier(callee) ? callee.text : isProperty ? callee.name.text : null;
      const name = bare !== null && ts.isIdentifier(callee) ? (fsBindings.get(bare) ?? bare) : bare;
      if (isProperty && /^(push|unshift|concat)$/.test(callee.name.text) && hasCredentialFlag(node.arguments)) add("argv-credential-flag", node);

      const receiver = isProperty ? callee.expression : null;
      const regexExec = name === "exec" && receiver !== null
        && (ts.isRegularExpressionLiteral(receiver) || /^[A-Z][A-Z0-9_]*$|(re|regex|pattern|rx)$/i.test(receiver.getText(sf)));
      if (name !== null && EXEC_CALLEES.has(name) && !regexExec) {
        execCalls++;
        if (node.arguments.some((arg) => namesIn(arg).some((n) => CREDENTIAL_NAME.test(n)))) add("argv-credential", node);
      }

      const fromFs = ts.isIdentifier(callee) ? fsBindings.has(callee.text) : receiver !== null && fsNamespaces.has(receiver.getText(sf).replace(/\.promises$/, ""));
      if (name !== null && WRITE_CALLEES.has(name) && node.arguments.length >= 1 && ((name !== "open" && name !== "openSync") || fromFs)) {
        const rest = node.arguments.slice(1).map((a) => a.getText(sf)).join(" ");
        const readOnly = (name === "open" || name === "openSync")
          && (/^["']r["']$/.test(node.arguments[1]?.getText(sf) ?? "") || (rest.includes('O_RDONLY') && !/O_CREAT|O_WRONLY|O_RDWR|O_APPEND/.test(rest)) || node.arguments.length === 1);
        if (!readOnly) {
          writeCalls++;
          const named = node.arguments.slice(0, 2).some((arg) => namesIn(arg).some((n) => CREDENTIAL_NAME.test(n)));
          const fn = enclosingFunctionName(node, sf);
          if (named || (fn !== null && CREDENTIAL_NAME.test(fn))) add(SAFE_MODE.test(rest) ? "credential-write-ok" : "credential-write-mode", node);
        }
      }
    }
    node.forEachChild(visit);
  };
  visit(sf);
  return { execCalls, writeCalls, findings };
}

const SOURCE_EXT = /\.(ts|tsx|js|mjs|cjs)$/;
const isTestFile = (rel: string): boolean => /\.(test|spec)\.[a-z]+$/.test(rel) || /(^|\/)(test|tests|__tests__)\//.test(rel);

/** Every non-test source file under `packages/<pkg>/src`, plus the daemon's shipped asset scripts, as repo-relative posix paths. */
export function listScannedFiles(repoRoot: string): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (SOURCE_EXT.test(entry.name) && !entry.name.endsWith(".d.ts")) {
        const rel = path.relative(repoRoot, full).split(path.sep).join("/");
        if (!isTestFile(rel)) files.push(rel);
      }
    }
  };
  const packages = path.join(repoRoot, "packages");
  for (const pkg of fs.readdirSync(packages, { withFileTypes: true })) {
    const src = path.join(packages, pkg.name, "src");
    if (pkg.isDirectory() && fs.existsSync(src)) walk(src);
  }
  const assets = path.join(packages, "daemon", "assets");
  if (fs.existsSync(assets)) walk(assets);
  return files.sort();
}

export function scanCredentialTree(repoRoot: string): CredentialExposureScan {
  const files = listScannedFiles(repoRoot);
  let execCalls = 0;
  let writeCalls = 0;
  const findings: CredentialExposureFinding[] = [];
  for (const rel of files) {
    const one = scanCredentialExposure(rel, fs.readFileSync(path.join(repoRoot, rel), "utf8"));
    execCalls += one.execCalls;
    writeCalls += one.writeCalls;
    findings.push(...one.findings);
  }
  return { files: files.length, execCalls, writeCalls, findings };
}
