// workspaces-6rya: Whole-tree AST census enforcing that NO synchronous child-process call
// (`execFileSync`, `spawnSync`, `execSync`) anywhere in `packages/daemon/src` runs without an
// unconditional, positive, bounded `timeout` option.
//
// Threat line (bead workspaces-6rya):
//   in scope: a hung or slow child (git, a CLI probe) that blocks the daemon event loop on a
//             request or tick path;
//   out of scope: a child that is killed by the OS or a same-uid adversary.
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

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
  const directApiBindings = new Map<string, string>();
  const namespaceBindings = new Set<string>();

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
    return (isImport || isRequire) && isChildProcessModuleLiteral(cur.arguments[0]!);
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

/** Collect same-file const initializers AND optional/nullable parameter names so we reject `{ timeout }` where `timeout?: number`. */
function collectConstAndOptionalParams(sf: ts.SourceFile): {
  consts: Map<string, ts.Expression>;
  optionalParams: Set<string>;
} {
  const consts = new Map<string, ts.Expression>();
  const optionalParams = new Set<string>();
  const hasUndefinedType = (typeNode: ts.TypeNode | undefined): boolean => {
    if (!typeNode) return false;
    if (typeNode.kind === ts.SyntaxKind.UndefinedKeyword || typeNode.kind === ts.SyntaxKind.NullKeyword) return true;
    if (ts.isUnionTypeNode(typeNode)) return typeNode.types.some((t) => hasUndefinedType(t));
    return false;
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) !== 0
    ) {
      if (!consts.has(node.name.text)) consts.set(node.name.text, node.initializer);
    } else if (ts.isParameter(node) && ts.isIdentifier(node.name)) {
      if ((node.questionToken !== undefined || hasUndefinedType(node.type)) && node.initializer === undefined) {
        optionalParams.add(node.name.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { consts, optionalParams };
}

function classifyTimeoutValue(
  expr: ts.Expression,
  consts: Map<string, ts.Expression>,
  optionalParams: Set<string>,
  depth = 0,
): string | null {
  if (depth > 5) return null;
  const inner = unwrapExpr(expr);

  if (inner.kind === ts.SyntaxKind.UndefinedKeyword || inner.kind === ts.SyntaxKind.NullKeyword) {
    return "timeout is null/undefined";
  }
  if (ts.isIdentifier(inner)) {
    if (inner.text === "undefined" || inner.text === "Infinity" || inner.text === "NaN") {
      return `timeout is ${inner.text}`;
    }
    const init = consts.get(inner.text);
    if (init) return classifyTimeoutValue(init, consts, optionalParams, depth + 1);
    if (optionalParams.has(inner.text)) {
      return `timeout identifier '${inner.text}' comes from an optional/nullable parameter`;
    }
    return null;
  }
  if (ts.isNumericLiteral(inner)) {
    const val = Number(inner.text);
    if (!Number.isFinite(val) || val <= 0) return `timeout must be > 0 (got ${inner.text})`;
    return null;
  }
  if (ts.isPrefixUnaryExpression(inner) && inner.operator === ts.SyntaxKind.MinusToken) {
    return "timeout is negative";
  }
  if (ts.isConditionalExpression(inner)) {
    const left = classifyTimeoutValue(inner.whenTrue, consts, optionalParams, depth + 1);
    if (left) return left;
    return classifyTimeoutValue(inner.whenFalse, consts, optionalParams, depth + 1);
  }
  if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) {
    return classifyTimeoutValue(inner.right, consts, optionalParams, depth + 1);
  }
  return null;
}

function resolveOptionsArgument(api: string, call: ts.CallExpression): ts.Expression | null {
  if (api === "execSync") {
    return call.arguments.length >= 2 ? call.arguments[1]! : null;
  }
  // execFileSync / spawnSync: (file, options?) or (file, args, options?)
  if (call.arguments.length >= 3) return call.arguments[2]!;
  if (call.arguments.length === 2) {
    const second = unwrapExpr(call.arguments[1]!);
    if (ts.isArrayLiteralExpression(second)) return null;
    if (ts.isObjectLiteralExpression(second)) return second;
    // Two-arg call where arg 1 is a non-object identifier (e.g. `args`): options omitted.
    return null;
  }
  return null;
}

function resolveOptionsObject(expr: ts.Expression, consts: Map<string, ts.Expression>): ts.ObjectLiteralExpression | null {
  const inner = unwrapExpr(expr);
  if (ts.isObjectLiteralExpression(inner)) return inner;
  if (ts.isIdentifier(inner)) {
    const init = consts.get(inner.text);
    if (init) {
      const unwrapped = unwrapExpr(init);
      if (ts.isObjectLiteralExpression(unwrapped)) return unwrapped;
    }
  }
  return null;
}

function inspectSourceText(fileLabel: string, sourceText: string): {
  totalSyncCalls: number;
  findings: UnboundedSyncChildFinding[];
} {
  const sf = ts.createSourceFile(fileLabel, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const { directApiBindings, namespaceBindings } = collectChildProcessBindings(sf);
  const { consts, optionalParams } = collectConstAndOptionalParams(sf);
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
          isChildProcessModuleLiteral(awaited.arguments[0]!)
        ) {
          return inner.name.text;
        }
      }
      if (
        ts.isCallExpression(target) &&
        ts.isIdentifier(target.expression) &&
        target.expression.text === "require" &&
        target.arguments.length >= 1 &&
        isChildProcessModuleLiteral(target.arguments[0]!)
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
          const obj = resolveOptionsObject(optsExpr, consts);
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
              const badReason = classifyTimeoutValue(valueExpr, consts, optionalParams);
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
    const badCases: Array<[string, string]> = [
      ["missing options", `import { execFileSync } from "node:child_process"; execFileSync("git", ["status"]);`],
      ["options without timeout", `import { spawnSync } from "node:child_process"; spawnSync("command -v x", { shell: true, stdio: "ignore" });`],
      ["conditional spread timeout", `import { execFileSync } from "node:child_process"; function f(b?: number) { execFileSync("git", ["status"], { ...(b !== undefined ? { timeout: b } : {}), encoding: "utf8" }); }`],
      ["timeout: 0", `import { execSync } from "node:child_process"; execSync("ls", { timeout: 0 });`],
      ["timeout: undefined", `import { execFileSync } from "node:child_process"; execFileSync("ps", [], { timeout: undefined });`],
      ["optional param timeout", `import { execFileSync } from "node:child_process"; function f(timeout?: number) { execFileSync("git", [], { timeout }); }`],
      ["aliased import", `import { execFileSync as run } from "child_process"; run("git", ["status"]);`],
      ["namespace import", `import * as cp from "node:child_process"; cp.spawnSync("ps", ["-p", "1"]);`],
      ["dynamic import", `async function f() { const { execSync } = await import("node:child_process"); execSync("git status"); }`],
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
    `;
    const goodRes = inspectSourceText("<synthetic:good>", goodSrc);
    expect(goodRes.totalSyncCalls).toBe(2);
    expect(goodRes.findings).toEqual([]);
  });

  it("whole-tree scan of packages/daemon/src finds zero unbounded execFileSync/spawnSync/execSync calls", () => {
    const files = listTsFiles(DAEMON_SRC_DIR);
    // Anti-vacuity: confirm we scanned the entire daemon src tree.
    expect(files.length).toBeGreaterThanOrEqual(1400);

    let totalSyncCalls = 0;
    const allFindings: UnboundedSyncChildFinding[] = [];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      if (!text.includes("child_process")) continue;
      const rel = relative(DAEMON_SRC_DIR, file);
      const { totalSyncCalls: count, findings } = inspectSourceText(rel, text);
      totalSyncCalls += count;
      allFindings.push(...findings);
    }

    // Anti-vacuity: confirm we inspected the real sync calls across daemon src.
    expect(totalSyncCalls).toBeGreaterThan(0);
    expect(allFindings).toEqual([]);
  });
});
