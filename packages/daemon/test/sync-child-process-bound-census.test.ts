// workspaces-6rya: Whole-tree AST census enforcing that NO synchronous child-process call
// (`execFileSync`, `spawnSync`, `execSync`) anywhere in `packages/daemon/src` runs without an
// unconditional, positive, bounded `timeout` option.
//
// Threat line (bead workspaces-6rya):
//   in scope: a hung or slow child (git, a CLI probe) that blocks the daemon event loop on a
//             request or tick path;
//   out of scope: a child that is killed by the OS or a same-uid adversary.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { must } from "./helpers/must.js";

const DAEMON_SRC_DIR = fileURLToPath(new URL("../src", import.meta.url));
const SYNC_CHILD_APIS = new Set(["execFileSync", "spawnSync", "execSync"]);
const CHILD_PROCESS_SPECIFIERS = new Set(["node:child_process", "child_process"]);

export interface UnboundedSyncChildFinding {
  file: string;
  line: number;
  api: string;
  reason: string;
}

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      out.push(...listTsFiles(full));
    } else if (/\.(ts|mts|cts)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isChildProcessModuleLiteral(expr: ts.Expression): boolean {
  const inner = unwrapExpr(expr);
  return ts.isStringLiteralLike(inner) && CHILD_PROCESS_SPECIFIERS.has(inner.text);
}

/** Collect bindings in `sourceFile` that refer to sync child_process APIs or child_process namespaces. */
function collectChildProcessBindings(sf: ts.SourceFile): {
  directApiBindings: Map<string, string>;
  namespaceBindings: Set<string>;
} {
  const directApiBindings: Map<string, string> = new Map();
  const namespaceBindings: Set<string> = new Set();

  const recordObjectBinding = (pattern: ts.ObjectBindingPattern): void => {
    for (const el of pattern.elements) {
      const imported = el.propertyName
        ? ts.isIdentifier(el.propertyName) || ts.isStringLiteralLike(el.propertyName)
          ? el.propertyName.text
          : null
        : ts.isIdentifier(el.name)
          ? el.name.text
          : null;
      if (imported && SYNC_CHILD_APIS.has(imported) && ts.isIdentifier(el.name)) {
        directApiBindings.set(el.name.text, imported);
      }
    }
  };

  const isDynamicChildProcessExpr = (expr: ts.Expression): boolean => {
    let cur = unwrapExpr(expr);
    if (ts.isAwaitExpression(cur)) cur = unwrapExpr(cur.expression);
    if (!ts.isCallExpression(cur) || cur.arguments.length < 1) return false;
    const callee = cur.expression;
    const isImport = callee.kind === ts.SyntaxKind.ImportKeyword;
    const isRequire = ts.isIdentifier(callee) && callee.text === "require";
    return (isImport || isRequire) && isChildProcessModuleLiteral(must(cur.arguments[0]));
  };

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && isChildProcessModuleLiteral(node.moduleSpecifier) && node.importClause) {
      if (node.importClause.name) {
        namespaceBindings.add(node.importClause.name.text);
      }
      const named = node.importClause.namedBindings;
      if (named) {
        if (ts.isNamespaceImport(named)) {
          namespaceBindings.add(named.name.text);
        } else if (ts.isNamedImports(named)) {
          for (const spec of named.elements) {
            const imported = spec.propertyName ? spec.propertyName.text : spec.name.text;
            if (SYNC_CHILD_APIS.has(imported)) {
              directApiBindings.set(spec.name.text, imported);
            }
          }
        }
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer && isDynamicChildProcessExpr(node.initializer)) {
      if (ts.isIdentifier(node.name)) {
        namespaceBindings.add(node.name.text);
      } else if (ts.isObjectBindingPattern(node.name)) {
        recordObjectBinding(node.name);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { directApiBindings, namespaceBindings };
}

type LocalBinding =
  | { kind: "const"; init: ts.Expression }
  | { kind: "param"; param: ts.ParameterDeclaration }
  | { kind: "import"; specifier: string; importedName: string }
  | { kind: "non_const" }
  | { kind: "unknown" };

function parentOf(n: ts.Node): ts.Node | undefined {
  return ts.isSourceFile(n) ? undefined : n.parent;
}

/** Resolve an identifier lexically from `fromNode` upward to enclosing params, consts, non-consts, or file imports. */
function resolveLocalBinding(name: string, fromNode: ts.Node, sf: ts.SourceFile): LocalBinding {
  let cur: ts.Node | undefined = parentOf(fromNode);
  while (cur) {
    if (ts.isFunctionLike(cur)) {
      for (const param of cur.parameters) {
        if (ts.isIdentifier(param.name) && param.name.text === name) {
          return { kind: "param", param };
        }
      }
    }
    if (ts.isBlock(cur) || ts.isSourceFile(cur) || ts.isModuleBlock(cur)) {
      for (const stmt of cur.statements) {
        if (!ts.isVariableStatement(stmt)) continue;
        const isConst = (ts.getCombinedNodeFlags(stmt.declarationList) & ts.NodeFlags.Const) !== 0;
        for (const decl of stmt.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.name.text === name) {
            return isConst && decl.initializer ? { kind: "const", init: decl.initializer } : { kind: "non_const" };
          }
        }
      }
    }
    cur = parentOf(cur);
  }

  for (const stmt of sf.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteralLike(stmt.moduleSpecifier) &&
      stmt.importClause?.namedBindings &&
      ts.isNamedImports(stmt.importClause.namedBindings)
    ) {
      for (const spec of stmt.importClause.namedBindings.elements) {
        if (spec.name.text === name) {
          const importedName = spec.propertyName ? spec.propertyName.text : spec.name.text;
          return { kind: "import", specifier: stmt.moduleSpecifier.text, importedName };
        }
      }
    }
  }
  return { kind: "unknown" };
}

function resolveImportedConst(
  fromFilePath: string,
  specifier: string,
  importedName: string,
  fileCache: Map<string, ts.SourceFile>,
): { sf: ts.SourceFile; filePath: string; init: ts.Expression } | null {
  if (!specifier.startsWith(".")) return null;
  const base = resolve(dirname(fromFilePath), specifier.replace(/\.(?:[cm]?js)$/, ""));
  const candidates = [`${base}.ts`, `${base}.mts`, `${base}.cts`, join(base, "index.ts")];
  const targetPath = candidates.find((p) => existsSync(p));
  if (!targetPath) return null;
  let targetSf = fileCache.get(targetPath);
  if (!targetSf) {
    targetSf = ts.createSourceFile(targetPath, readFileSync(targetPath, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    fileCache.set(targetPath, targetSf);
  }
  for (const stmt of targetSf.statements) {
    if (!ts.isVariableStatement(stmt)) continue;
    const isExported = stmt.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    const isConst = (ts.getCombinedNodeFlags(stmt.declarationList) & ts.NodeFlags.Const) !== 0;
    if (!isExported || !isConst) continue;
    for (const decl of stmt.declarationList.declarations) {
      if (ts.isIdentifier(decl.name) && decl.name.text === importedName && decl.initializer) {
        return { sf: targetSf, filePath: targetPath, init: decl.initializer };
      }
    }
  }
  return null;
}

/**
 * Strict fail-closed allowlist (workspaces-6rya F2): accepts ONLY statically proven positive bounded expressions:
 *  - positive finite numeric literal (`5_000`)
 *  - `const` identifier (local or relative-imported) whose initializer is allowlisted
 *  - non-optional `number`-typed parameter (or parameter with an allowlisted default)
 *  - `Math.max(<allowlisted-positive>, ...)` with no statically known undefined/null/NaN arguments
 *  - `<expr> ?? <allowlisted-positive>`
 *  - `cond ? <allowlisted-positive> : <allowlisted-positive>`
 * Rejects everything else (e.g. `opts.boundMs`, `opts?.timeoutMs`, arbitrary calls, mutable `let`s).
 */
function classifyTimeoutValue(
  expr: ts.Expression,
  sf: ts.SourceFile,
  filePath: string | null,
  fileCache: Map<string, ts.SourceFile>,
  depth = 0,
  seen: ReadonlySet<string> = new Set(),
): string | null {
  if (depth > 6) return "timeout expression exceeds static allowlist resolution depth";
  const inner = unwrapExpr(expr);

  if (inner.kind === ts.SyntaxKind.UndefinedKeyword || inner.kind === ts.SyntaxKind.NullKeyword) {
    return "timeout is null/undefined";
  }
  if (ts.isPrefixUnaryExpression(inner) && inner.operator === ts.SyntaxKind.MinusToken) {
    return "timeout is negative";
  }
  if (ts.isNumericLiteral(inner)) {
    const val = Number(inner.text);
    if (!Number.isFinite(val) || val <= 0) return `timeout must be > 0 (got ${inner.text})`;
    return null;
  }
  if (
    ts.isCallExpression(inner) &&
    ts.isPropertyAccessExpression(inner.expression) &&
    ts.isIdentifier(inner.expression.expression) &&
    inner.expression.expression.text === "Math" &&
    inner.expression.name.text === "max" &&
    inner.arguments.length >= 1
  ) {
    for (const arg of inner.arguments) {
      if (ts.isSpreadElement(arg)) return "Math.max(...) timeout uses spread argument";
      const unwrappedArg = unwrapExpr(arg);
      if (
        unwrappedArg.kind === ts.SyntaxKind.UndefinedKeyword ||
        unwrappedArg.kind === ts.SyntaxKind.NullKeyword ||
        (ts.isIdentifier(unwrappedArg) && (unwrappedArg.text === "undefined" || unwrappedArg.text === "NaN"))
      ) {
        return "Math.max(...) timeout contains undefined/null/NaN argument";
      }
    }
    const hasPositive = inner.arguments.some(
      (arg) => classifyTimeoutValue(arg, sf, filePath, fileCache, depth + 1, seen) === null,
    );
    return hasPositive ? null : "Math.max(...) timeout has no statically proven positive bound argument";
  }
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    return classifyTimeoutValue(inner.right, sf, filePath, fileCache, depth + 1, seen);
  }
  if (ts.isConditionalExpression(inner)) {
    const left = classifyTimeoutValue(inner.whenTrue, sf, filePath, fileCache, depth + 1, seen);
    if (left) return left;
    return classifyTimeoutValue(inner.whenFalse, sf, filePath, fileCache, depth + 1, seen);
  }
  if (ts.isIdentifier(inner)) {
    if (inner.text === "undefined" || inner.text === "Infinity" || inner.text === "NaN") {
      return `timeout is ${inner.text}`;
    }
    const cycleKey = `${filePath ?? "<synthetic>"}:${inner.text}`;
    if (seen.has(cycleKey)) return `timeout identifier '${inner.text}' has cyclic definition`;
    const nextSeen = new Set(seen);
    nextSeen.add(cycleKey);

    const binding = resolveLocalBinding(inner.text, inner, sf);
    if (binding.kind === "const") {
      return classifyTimeoutValue(binding.init, sf, filePath, fileCache, depth + 1, nextSeen);
    }
    if (binding.kind === "param") {
      if (binding.param.initializer) {
        return classifyTimeoutValue(binding.param.initializer, sf, filePath, fileCache, depth + 1, nextSeen);
      }
      if (binding.param.questionToken === undefined && binding.param.type?.kind === ts.SyntaxKind.NumberKeyword) {
        return null;
      }
      return `timeout identifier '${inner.text}' comes from an optional, nullable, or non-number parameter`;
    }
    if (binding.kind === "import") {
      if (filePath) {
        const imported = resolveImportedConst(filePath, binding.specifier, binding.importedName, fileCache);
        if (imported) {
          return classifyTimeoutValue(imported.init, imported.sf, imported.filePath, fileCache, depth + 1, nextSeen);
        }
      }
      return `imported timeout identifier '${inner.text}' is not a statically proven positive const`;
    }
    if (binding.kind === "non_const") {
      return `timeout identifier '${inner.text}' is not a const binding`;
    }
    return `timeout identifier '${inner.text}' is not statically proven positive/bounded`;
  }

  return `timeout expression (${ts.SyntaxKind[inner.kind]}) is not in the statically bounded positive allowlist`;
}

function resolveOptionsArgument(api: string, call: ts.CallExpression): ts.Expression | null {
  if (api === "execSync") {
    return call.arguments.length >= 2 ? must(call.arguments[1]) : null;
  }
  // execFileSync / spawnSync: (file, options?) or (file, args, options?)
  if (call.arguments.length >= 3) return must(call.arguments[2]);
  if (call.arguments.length === 2) {
    const second = unwrapExpr(must(call.arguments[1]));
    if (ts.isArrayLiteralExpression(second)) return null;
    if (ts.isObjectLiteralExpression(second)) return second;
    // Two-arg call where arg 1 is a non-object identifier (e.g. `args`): options omitted.
    return null;
  }
  return null;
}

function resolveOptionsObject(expr: ts.Expression, sf: ts.SourceFile): ts.ObjectLiteralExpression | null {
  const inner = unwrapExpr(expr);
  if (ts.isObjectLiteralExpression(inner)) return inner;
  if (ts.isIdentifier(inner)) {
    const binding = resolveLocalBinding(inner.text, inner, sf);
    if (binding.kind === "const") {
      const unwrapped = unwrapExpr(binding.init);
      if (ts.isObjectLiteralExpression(unwrapped)) return unwrapped;
    }
  }
  return null;
}

function inspectSourceText(
  fileLabel: string,
  sourceText: string,
  filePath: string | null = null,
  fileCache: Map<string, ts.SourceFile> = new Map(),
): {
  totalSyncCalls: number;
  findings: UnboundedSyncChildFinding[];
} {
  const sf = ts.createSourceFile(fileLabel, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const { directApiBindings, namespaceBindings } = collectChildProcessBindings(sf);
  const findings: UnboundedSyncChildFinding[] = [];
  let totalSyncCalls = 0;

  const resolveSyncApi = (callee: ts.Expression): string | null => {
    const inner = unwrapExpr(callee);
    if (ts.isIdentifier(inner)) {
      return directApiBindings.get(inner.text) ?? null;
    }
    if (ts.isPropertyAccessExpression(inner) && SYNC_CHILD_APIS.has(inner.name.text)) {
      const target = unwrapExpr(inner.expression);
      if (ts.isIdentifier(target) && namespaceBindings.has(target.text)) {
        return inner.name.text;
      }
      if (ts.isAwaitExpression(target)) {
        const awaited = unwrapExpr(target.expression);
        if (
          ts.isCallExpression(awaited) &&
          awaited.expression.kind === ts.SyntaxKind.ImportKeyword &&
          awaited.arguments.length >= 1 &&
          isChildProcessModuleLiteral(must(awaited.arguments[0]))
        ) {
          return inner.name.text;
        }
      }
      if (
        ts.isCallExpression(target) &&
        ts.isIdentifier(target.expression) &&
        target.expression.text === "require" &&
        target.arguments.length >= 1 &&
        isChildProcessModuleLiteral(must(target.arguments[0]))
      ) {
        return inner.name.text;
      }
    }
    return null;
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const api = resolveSyncApi(node.expression);
      if (api) {
        totalSyncCalls += 1;
        const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
        const optsExpr = resolveOptionsArgument(api, node);
        if (!optsExpr) {
          findings.push({ file: fileLabel, line, api, reason: "missing options object with bounded timeout" });
        } else {
          const obj = resolveOptionsObject(optsExpr, sf);
          if (!obj) {
            findings.push({ file: fileLabel, line, api, reason: "options argument is not a statically inspectable object literal with timeout" });
          } else {
            // Find an UNCONDITIONAL `timeout` property directly on the options object literal.
            let timeoutProp: ts.PropertyAssignment | ts.ShorthandPropertyAssignment | null = null;
            for (const prop of obj.properties) {
              if (ts.isPropertyAssignment(prop)) {
                const name = ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name) ? prop.name.text : null;
                if (name === "timeout") timeoutProp = prop;
              } else if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === "timeout") {
                timeoutProp = prop;
              }
            }
            if (!timeoutProp) {
              findings.push({ file: fileLabel, line, api, reason: "options object lacks an unconditional timeout property" });
            } else {
              const valueExpr = ts.isPropertyAssignment(timeoutProp) ? timeoutProp.initializer : timeoutProp.name;
              const badReason = classifyTimeoutValue(valueExpr, sf, filePath, fileCache);
              if (badReason) {
                findings.push({ file: fileLabel, line, api, reason: badReason });
              }
            }
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return { totalSyncCalls, findings };
}

describe("workspaces-6rya census: every synchronous child-process call in packages/daemon/src is bounded", () => {
  it("positive controls: catches unbounded, conditional-spread, aliased, namespace, dynamic-import, and zero/undefined timeout sync calls, and accepts bounded ones", () => {
    const badCases: [string, string][] = [
      ["missing options", `import { execFileSync } from "node:child_process"; execFileSync("git", ["status"]);`],
      ["options without timeout", `import { spawnSync } from "node:child_process"; spawnSync("command -v x", { shell: true, stdio: "ignore" });`],
      ["conditional spread timeout", `import { execFileSync } from "node:child_process"; function f(b?: number) { execFileSync("git", ["status"], { ...(b !== undefined ? { timeout: b } : {}), encoding: "utf8" }); }`],
      ["timeout: 0", `import { execSync } from "node:child_process"; execSync("ls", { timeout: 0 });`],
      ["timeout: undefined", `import { execFileSync } from "node:child_process"; execFileSync("ps", [], { timeout: undefined });`],
      ["optional param timeout", `import { execFileSync } from "node:child_process"; function f(timeout?: number) { execFileSync("git", [], { timeout }); }`],
      ["aliased import", `import { execFileSync as run } from "child_process"; run("git", ["status"]);`],
      ["namespace import", `import * as cp from "node:child_process"; cp.spawnSync("ps", ["-p", "1"]);`],
      ["dynamic import", `async function f() { const { execSync } = await import("node:child_process"); execSync("git status"); }`],
      ["optional property access (F2)", `import { execFileSync } from "node:child_process"; function f(opts: { boundMs?: number }) { execFileSync("git", ["status"], { timeout: opts.boundMs }); }`],
      ["optional chaining timeout (F2)", `import { execFileSync } from "node:child_process"; function f(opts?: { timeoutMs?: number }) { execFileSync("git", ["status"], { timeout: opts?.timeoutMs }); }`],
      ["const alias of optional property (F2)", `import { execFileSync } from "node:child_process"; function f(opts: { boundMs?: number }) { const t = opts.boundMs; execFileSync("git", ["status"], { timeout: t }); }`],
      ["arbitrary call expression timeout (F2)", `import { execFileSync } from "node:child_process"; declare function getTimeout(): number | undefined; execFileSync("git", ["status"], { timeout: getTimeout() });`],
      ["mutable let timeout (F2)", `import { execFileSync } from "node:child_process"; let t: number | undefined = 5000; execFileSync("git", ["status"], { timeout: t });`],
    ];
    for (const [label, src] of badCases) {
      const res = inspectSourceText(`<synthetic:${label}>`, src);
      expect(res.totalSyncCalls, `${label}: must see the sync call`).toBe(1);
      expect(res.findings.length, `${label}: must report unbounded sync call`).toBe(1);
    }

    const goodSrc = `
      import { execFileSync, spawnSync } from "node:child_process";
      const BOUND_MS = 5_000;
      execFileSync("git", ["status"], { timeout: BOUND_MS, killSignal: "SIGKILL" });
      spawnSync("ps", ["-p", "1"], { timeout: 3_000, killSignal: "SIGKILL" });
      function withOptional(opts: { boundMs?: number }) {
        const clamped = Math.max(1, Math.trunc(opts.boundMs ?? BOUND_MS));
        execFileSync("git", ["status"], { timeout: clamped, killSignal: "SIGKILL" });
        execFileSync("git", ["status"], { timeout: opts.boundMs ?? 2_000, killSignal: "SIGKILL" });
      }
      function withRequired(timeout: number, fast: boolean) {
        execFileSync("git", ["status"], { timeout, killSignal: "SIGKILL" });
        execFileSync("git", ["status"], { timeout: fast ? 1_000 : BOUND_MS, killSignal: "SIGKILL" });
      }
    `;
    const goodRes = inspectSourceText("<synthetic:good>", goodSrc);
    expect(goodRes.totalSyncCalls).toBe(6);
    expect(goodRes.findings).toEqual([]);
  });

  it("whole-tree scan of packages/daemon/src finds zero unbounded execFileSync/spawnSync/execSync calls", () => {
    const files = listTsFiles(DAEMON_SRC_DIR);
    // Anti-vacuity: confirm we scanned the entire daemon src tree.
    expect(files.length).toBeGreaterThanOrEqual(1400);

    let totalSyncCalls = 0;
    const allFindings: UnboundedSyncChildFinding[] = [];
    const fileCache: Map<string, ts.SourceFile> = new Map();
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      if (!text.includes("child_process")) continue;
      const rel = relative(DAEMON_SRC_DIR, file);
      const { totalSyncCalls: count, findings } = inspectSourceText(rel, text, file, fileCache);
      totalSyncCalls += count;
      allFindings.push(...findings);
    }

    // Anti-vacuity: confirm we inspected the real sync calls across daemon src.
    expect(totalSyncCalls).toBeGreaterThan(0);
    expect(allFindings).toEqual([]);
  });
});
