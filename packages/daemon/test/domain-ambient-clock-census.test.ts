// workspaces-43k2.76.13 (C12): whole-tree AST census pin forbidding ambient wall-clock,
// monotonic-clock, process.pid, process.std{out,err}.write reads, raw zero-arg clock callbacks,
// uncalled function-reference defaults (e.g. `?? Date.now`, `= Date.now`), duplicate custom now()
// ports, and hidden injectable-clock defaults anywhere under packages/daemon/src/domain/.
//
// Canonical ports (the ONLY allowed clock port declarations in domain/):
//   - Clock { now(): Instant }            in domain/time-values.ts
//   - MonotonicClock { nowMs(): number }  in domain/monotonic-clock.ts
//   - ProcessIdentity                     in domain/time-values.ts
//
// CoS decision 2026-12-17: defaults of an injectable clock ARE ambient reads (no hidden defaults;
// explicit required clock parameter + composition-root wiring).
// CoS note 2026-12-17T19:47:07Z: must catch BOTH (1) raw zero-arg clock callbacks (e.g.
// `now: () => Date`, `clock: () => Instant`, with or without defaults) and (2) uncalled
// function-reference defaults (`?? Date.now`, `= Date.now`).
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { ContextUsageStore, FRESHNESS_THRESHOLD_MS } from "../src/domain/context-usage-store.js";
import type { ContextUsageSources } from "../src/domain/context-usage-sources.js";
import { connectionsProjection } from "../src/domain/gateway/connections-projection.js";
import { instantOf, timeTextOf } from "../src/domain/time-values.js";
import { FakeContextUsageRecords } from "./helpers/fake-context-usage-records.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";

const DOMAIN_ROOT = fileURLToPath(new URL("../src/domain/", import.meta.url));
const PROCESS_SPECIFIERS = new Set(["node:process", "process"]);
const PERF_SPECIFIERS = new Set(["node:perf_hooks", "perf_hooks"]);

/** Canonical clock port declaration files exempted from custom_now_port checks. */
const CANONICAL_WALL_CLOCK_FILE = "time-values.ts";
const CANONICAL_MONOTONIC_CLOCK_FILE = "monotonic-clock.ts";

export type DomainClockViolationKind =
  | "ambient_new_date"
  | "ambient_date_call"
  | "ambient_date_now_call"
  | "ambient_date_now_ref"
  | "ambient_performance_now"
  | "ambient_process_hrtime"
  | "ambient_process_pid"
  | "ambient_process_stdio"
  | "raw_clock_callback"
  | "custom_now_port"
  | "hidden_clock_default";

export interface DomainClockViolation {
  readonly file: string;
  readonly line: number;
  readonly kind: DomainClockViolationKind;
  readonly snippet: string;
}

function collectDomainTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectDomainTsFiles(full));
    } else if (entry.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

function unwrapExpr(expr: ts.Expression): ts.Expression {
  let cur = expr;
  for (;;) {
    if (
      ts.isParenthesizedExpression(cur)
      || ts.isNonNullExpression(cur)
      || ts.isAsExpression(cur)
      || ts.isSatisfiesExpression(cur)
      || ts.isTypeAssertionExpression(cur)
    ) {
      cur = cur.expression;
    } else {
      return cur;
    }
  }
}

function isStringKey(expr: ts.Expression | undefined, target: string): boolean {
  if (expr === undefined) return false;
  const inner = unwrapExpr(expr);
  return ts.isStringLiteralLike(inner) && inner.text === target;
}

function propertyNameText(name: ts.PropertyName | undefined): string | null {
  if (!name) return null;
  if (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) return name.text;
  if (ts.isComputedPropertyName(name)) {
    const inner = unwrapExpr(name.expression);
    return ts.isStringLiteralLike(inner) ? inner.text : null;
  }
  return null;
}

function isGlobalHost(expr: ts.Expression): boolean {
  const inner = unwrapExpr(expr);
  return ts.isIdentifier(inner) && (inner.text === "globalThis" || inner.text === "global");
}

function isDateIdent(expr: ts.Expression, dateAliases: ReadonlySet<string>, shadowed: ReadonlySet<string>): boolean {
  const inner = unwrapExpr(expr);
  if (ts.isIdentifier(inner)) {
    if (inner.text === "Date" && !shadowed.has("Date")) return true;
    if (dateAliases.has(inner.text) && !shadowed.has(inner.text)) return true;
  }
  if (ts.isPropertyAccessExpression(inner) && inner.name.text === "Date" && isGlobalHost(inner.expression)) return true;
  if (ts.isElementAccessExpression(inner) && isStringKey(inner.argumentExpression, "Date") && isGlobalHost(inner.expression)) return true;
  return false;
}

function isPerformanceExpr(expr: ts.Expression, perfAliases: ReadonlySet<string>, shadowed: ReadonlySet<string>): boolean {
  const inner = unwrapExpr(expr);
  if (ts.isIdentifier(inner) && ((inner.text === "performance" && !shadowed.has("performance")) || perfAliases.has(inner.text))) return true;
  if (ts.isPropertyAccessExpression(inner) && inner.name.text === "performance" && isGlobalHost(inner.expression)) return true;
  if (ts.isElementAccessExpression(inner) && isStringKey(inner.argumentExpression, "performance") && isGlobalHost(inner.expression)) return true;
  return false;
}

function isModuleImportCall(expr: ts.Expression, specifiers: ReadonlySet<string>): boolean {
  const inner = unwrapExpr(expr);
  if (ts.isAwaitExpression(inner)) return isModuleImportCall(inner.expression, specifiers);
  if (!ts.isCallExpression(inner)) return false;
  const arg = inner.arguments[0];
  if (!arg) return false;
  const unwrapped = unwrapExpr(arg);
  if (!ts.isStringLiteralLike(unwrapped) || !specifiers.has(unwrapped.text)) return false;
  if (inner.expression.kind === ts.SyntaxKind.ImportKeyword) return true;
  return ts.isIdentifier(inner.expression) && inner.expression.text === "require";
}

function isProcessExpr(expr: ts.Expression, processAliases: ReadonlySet<string>, shadowed: ReadonlySet<string>): boolean {
  const inner = unwrapExpr(expr);
  if (ts.isIdentifier(inner) && ((inner.text === "process" && !shadowed.has("process")) || processAliases.has(inner.text))) return true;
  if (isModuleImportCall(inner, PROCESS_SPECIFIERS)) return true;
  if (ts.isPropertyAccessExpression(inner) && inner.name.text === "process" && isGlobalHost(inner.expression)) return true;
  if (ts.isElementAccessExpression(inner) && isStringKey(inner.argumentExpression, "process") && isGlobalHost(inner.expression)) return true;
  return false;
}

function isPropertyNamed(node: ts.Node, target: string): node is ts.PropertyAccessExpression | ts.ElementAccessExpression {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === target;
  if (ts.isElementAccessExpression(node)) return isStringKey(node.argumentExpression, target);
  return false;
}

function unwrapFunctionType(typeNode: ts.TypeNode | undefined): ts.FunctionTypeNode | null {
  if (!typeNode) return null;
  if (ts.isFunctionTypeNode(typeNode)) return typeNode;
  if (ts.isParenthesizedTypeNode(typeNode)) return unwrapFunctionType(typeNode.type);
  if (ts.isUnionTypeNode(typeNode)) {
    for (const member of typeNode.types) {
      const fn = unwrapFunctionType(member);
      if (fn) return fn;
    }
  }
  return null;
}

function collectReturnTypeNames(typeNode: ts.TypeNode): Set<string> {
  const names: Set<string> = new Set();
  const visit = (t: ts.TypeNode): void => {
    if (ts.isParenthesizedTypeNode(t)) {
      visit(t.type);
    } else if (ts.isUnionTypeNode(t) || ts.isIntersectionTypeNode(t)) {
      for (const m of t.types) visit(m);
    } else if (t.kind === ts.SyntaxKind.NumberKeyword) {
      names.add("number");
    } else if (t.kind === ts.SyntaxKind.StringKeyword) {
      names.add("string");
    } else if (ts.isTypeReferenceNode(t)) {
      const name = ts.isIdentifier(t.typeName) ? t.typeName.text : t.typeName.right.text;
      names.add(name);
    }
  };
  visit(typeNode);
  return names;
}

const CLOCK_CALLBACK_NAME_RE =
  /^(?:now|nowMs|nowIso|nowDate|nowSec|nowSeconds|nowEpoch|nowEpochMs|clock|getNow|currentTime|currentDate|wallClock|monotonicNow|timeNow|timestamp|nowFn|clockFn|tick)$|Now(?:Ms|Iso|Date|Sec|Seconds|Fn)?$|Clock$/;

function isZeroArgClockCallbackType(name: string | null, typeNode: ts.TypeNode | undefined): boolean {
  const fn = unwrapFunctionType(typeNode);
  if (fn?.parameters.length !== 0) return false;
  const ret = collectReturnTypeNames(fn.type);
  // Any () => Date or () => Instant callback is unconditionally a raw clock callback.
  if (ret.has("Date") || ret.has("Instant")) return true;
  // () => number or () => string is a raw clock callback when named like a clock/now seam.
  if ((ret.has("number") || ret.has("string")) && name !== null && CLOCK_CALLBACK_NAME_RE.test(name)) {
    return true;
  }
  return false;
}

const HIDDEN_DEFAULT_CLOCK_IDENTS = new Set(["systemClock", "nodeMonotonicClock", "nodeProcessIdentity"]);

function isHiddenClockDefaultExpr(expr: ts.Expression): boolean {
  const inner = unwrapExpr(expr);
  return ts.isIdentifier(inner) && HIDDEN_DEFAULT_CLOCK_IDENTS.has(inner.text);
}

/**
 * TypeScript AST scanner for ambient clock/pid/stdio reads, uncalled Date.now references,
 * raw zero-arg clock callbacks, duplicate custom now() ports, and hidden clock defaults.
 */
export function scanDomainClockSource(source: string, relFile: string): DomainClockViolation[] {
  const sf = ts.createSourceFile(relFile, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations: DomainClockViolation[] = [];
  const processAliases: Set<string> = new Set();
  const perfAliases: Set<string> = new Set();
  const directStdioBindings: Set<string> = new Set();

  const record = (node: ts.Node, kind: DomainClockViolationKind): void => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    const snippet = node.getText(sf).replace(/\s+/g, " ").slice(0, 120);
    violations.push({ file: relFile, line: line + 1, kind, snippet });
  };

  const EMPTY_SHADOWED: ReadonlySet<string> = new Set();

  // Pass 1: collect module/variable aliases for process, performance, pid, hrtime, stdout/stderr.
  const collectAliases = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node)
      && node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword
      && ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const spec = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (PROCESS_SPECIFIERS.has(spec) && clause) {
        if (clause.name) processAliases.add(clause.name.text);
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            processAliases.add(clause.namedBindings.name.text);
          } else {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue;
              const imported = (el.propertyName ?? el.name).text;
              if (imported === "pid") {
                record(el, "ambient_process_pid");
              } else if (imported === "hrtime") {
                record(el, "ambient_process_hrtime");
              } else if (imported === "stdout" || imported === "stderr") {
                directStdioBindings.add(el.name.text);
              }
            }
          }
        }
      } else if (PERF_SPECIFIERS.has(spec) && clause) {
        if (clause.name) perfAliases.add(clause.name.text);
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            perfAliases.add(clause.namedBindings.name.text);
          } else {
            for (const el of clause.namedBindings.elements) {
              if (el.isTypeOnly) continue;
              const imported = (el.propertyName ?? el.name).text;
              if (imported === "performance") perfAliases.add(el.name.text);
            }
          }
        }
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = unwrapExpr(node.initializer);
      if (isProcessExpr(init, processAliases, EMPTY_SHADOWED)) {
        if (ts.isIdentifier(node.name)) {
          processAliases.add(node.name.text);
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            const key = el.propertyName ? propertyNameText(el.propertyName) : (ts.isIdentifier(el.name) ? el.name.text : null);
            if (key === "pid") record(el, "ambient_process_pid");
            else if (key === "hrtime") record(el, "ambient_process_hrtime");
            else if ((key === "stdout" || key === "stderr") && ts.isIdentifier(el.name)) {
              directStdioBindings.add(el.name.text);
            }
          }
        }
      } else if (isPerformanceExpr(init, perfAliases, EMPTY_SHADOWED)) {
        if (ts.isIdentifier(node.name)) {
          perfAliases.add(node.name.text);
        } else if (ts.isObjectBindingPattern(node.name)) {
          for (const el of node.name.elements) {
            const key = el.propertyName ? propertyNameText(el.propertyName) : (ts.isIdentifier(el.name) ? el.name.text : null);
            if (key === "now") record(el, "ambient_performance_now");
          }
        }
      }
    }
    ts.forEachChild(node, collectAliases);
  };
  collectAliases(sf);

  const GLOBAL_NAMES = new Set(["process", "performance", "Date"]);

  const enterScope = (
    container: ts.Node,
    parentShadowed: ReadonlySet<string>,
    parentDateAliases: ReadonlySet<string>,
  ): { shadowed: ReadonlySet<string>; dateAliases: ReadonlySet<string> } => {
    const nextShadowed = new Set(parentShadowed);
    const nextDateAliases = new Set(parentDateAliases);
    let changed = false;

    const shadow = (name: string): void => {
      if (GLOBAL_NAMES.has(name) || nextDateAliases.has(name)) {
        nextShadowed.add(name);
        nextDateAliases.delete(name);
        changed = true;
      }
    };
    const addShadowBinding = (nameNode: ts.BindingName): void => {
      if (ts.isIdentifier(nameNode)) {
        shadow(nameNode.text);
      } else {
        for (const el of nameNode.elements) {
          if (ts.isBindingElement(el)) addShadowBinding(el.name);
        }
      }
    };

    if (ts.isFunctionLike(container)) {
      for (const param of container.parameters) addShadowBinding(param.name);
    }

    const statements: readonly ts.Statement[] | undefined =
      ts.isSourceFile(container) || ts.isBlock(container) || ts.isModuleBlock(container)
      || ts.isCaseClause(container) || ts.isDefaultClause(container)
        ? container.statements
        : undefined;

    if (statements) {
      for (const stmt of statements) {
        if (!ts.isVariableStatement(stmt)) continue;
        for (const decl of stmt.declarationList.declarations) {
          const init = decl.initializer ? unwrapExpr(decl.initializer) : undefined;
          if (init !== undefined && isDateIdent(init, nextDateAliases, nextShadowed)) {
            if (ts.isIdentifier(decl.name)) {
              nextDateAliases.add(decl.name.text);
              nextShadowed.delete(decl.name.text);
              changed = true;
            }
            continue;
          }
          if (init !== undefined && isGlobalHost(init) && ts.isObjectBindingPattern(decl.name)) {
            let boundDateAlias = false;
            for (const el of decl.name.elements) {
              const key = el.propertyName ? propertyNameText(el.propertyName) : (ts.isIdentifier(el.name) ? el.name.text : null);
              if (key === "Date" && ts.isIdentifier(el.name)) {
                nextDateAliases.add(el.name.text);
                nextShadowed.delete(el.name.text);
                boundDateAlias = true;
                changed = true;
              } else {
                addShadowBinding(el.name);
              }
            }
            if (boundDateAlias) continue;
          }
          const isOtherGlobalAlias =
            init !== undefined
            && (isProcessExpr(init, processAliases, nextShadowed)
              || isPerformanceExpr(init, perfAliases, nextShadowed));
          if (!isOtherGlobalAlias) addShadowBinding(decl.name);
        }
      }
    }

    return changed
      ? { shadowed: nextShadowed, dateAliases: nextDateAliases }
      : { shadowed: parentShadowed, dateAliases: parentDateAliases };
  };

  // Pass 2: walk AST for all forbidden forms.
  const EMPTY_DATE_ALIASES: ReadonlySet<string> = new Set();
  const visit = (
    node: ts.Node,
    inType: boolean,
    shadowed: ReadonlySet<string>,
    dateAliases: ReadonlySet<string>,
  ): void => {
    const nextInType = inType || ts.isTypeNode(node);
    const isScopeNode =
      ts.isSourceFile(node) || ts.isFunctionLike(node) || ts.isBlock(node)
      || ts.isModuleBlock(node) || ts.isCaseClause(node) || ts.isDefaultClause(node);
    const scope = isScopeNode
      ? enterScope(node, shadowed, dateAliases)
      : { shadowed, dateAliases };
    const nextShadowed = scope.shadowed;
    const nextDateAliases = scope.dateAliases;

    // 0. Destructured `{ now } = Date` or `{ now } = D` (scope-aware so shadowed local Date is ignored)
    if (
      !nextInType
      && ts.isVariableDeclaration(node)
      && node.initializer
      && ts.isObjectBindingPattern(node.name)
      && isDateIdent(node.initializer, nextDateAliases, nextShadowed)
    ) {
      for (const el of node.name.elements) {
        const key = el.propertyName ? propertyNameText(el.propertyName) : (ts.isIdentifier(el.name) ? el.name.text : null);
        if (key === "now") record(el, "ambient_date_now_ref");
      }
    }

    // 1. new Date() (0-arg) — including aliased Date (`const D = Date; new D()`)
    if (!nextInType && ts.isNewExpression(node) && isDateIdent(node.expression, nextDateAliases, nextShadowed)) {
      const argCount = node.arguments ? node.arguments.length : 0;
      if (argCount === 0) {
        record(node, "ambient_new_date");
      }
    }

    // 2. Date() (0-arg call) — including aliased Date (`const D = Date; D()`)
    if (!nextInType && ts.isCallExpression(node) && isDateIdent(node.expression, nextDateAliases, nextShadowed) && node.arguments.length === 0) {
      record(node, "ambient_date_call");
    }

    // 3. Date.now() call AND bare uncalled Date.now reference (`?? Date.now`, `= Date.now`, `D.now()`, etc.)
    if (
      !nextInType
      && isPropertyNamed(node, "now")
      && isDateIdent(node.expression, nextDateAliases, nextShadowed)
    ) {
      if (ts.isCallExpression(node.parent) && node.parent.expression === node) {
        record(node.parent, "ambient_date_now_call");
      } else {
        record(node, "ambient_date_now_ref");
      }
    }

    // 4. performance.now() or bare performance.now reference
    if (
      !nextInType
      && isPropertyNamed(node, "now")
      && isPerformanceExpr(node.expression, perfAliases, nextShadowed)
    ) {
      record(ts.isCallExpression(node.parent) && node.parent.expression === node ? node.parent : node, "ambient_performance_now");
    }

    // 5. process.hrtime / process.hrtime.bigint()
    if (
      !nextInType
      && isPropertyNamed(node, "hrtime")
      && isProcessExpr(node.expression, processAliases, nextShadowed)
    ) {
      record(node, "ambient_process_hrtime");
    }

    // 6. process.pid
    if (
      !nextInType
      && isPropertyNamed(node, "pid")
      && isProcessExpr(node.expression, processAliases, nextShadowed)
    ) {
      record(node, "ambient_process_pid");
    }

    // 7. process.stdout.write / process.stderr.write (and aliased stdout.write / stderr.write)
    if (!nextInType && isPropertyNamed(node, "write")) {
      const target = unwrapExpr(node.expression);
      const isDirectStdio = ts.isIdentifier(target) && directStdioBindings.has(target.text);
      const isProcessStdio =
        (isPropertyNamed(target, "stdout") || isPropertyNamed(target, "stderr"))
        && isProcessExpr(target.expression, processAliases, nextShadowed);
      if (isDirectStdio || isProcessStdio) {
        record(ts.isCallExpression(node.parent) && node.parent.expression === node ? node.parent : node, "ambient_process_stdio");
      }
    }

    // 8. Raw zero-arg clock callbacks in parameters, properties, type aliases, variable declarations
    if (ts.isParameter(node)) {
      const paramName = ts.isIdentifier(node.name) ? node.name.text : null;
      if (isZeroArgClockCallbackType(paramName, node.type)) {
        record(node, "raw_clock_callback");
      }
      if (node.initializer && isHiddenClockDefaultExpr(node.initializer)) {
        record(node, "hidden_clock_default");
      }
    } else if (ts.isPropertySignature(node) || ts.isPropertyDeclaration(node)) {
      const propName = propertyNameText(node.name);
      if (isZeroArgClockCallbackType(propName, node.type)) {
        record(node, "raw_clock_callback");
      }
      if (ts.isPropertyDeclaration(node) && node.initializer && isHiddenClockDefaultExpr(node.initializer)) {
        record(node, "hidden_clock_default");
      }
    } else if (ts.isTypeAliasDeclaration(node)) {
      if (isZeroArgClockCallbackType(node.name.text, node.type)) {
        record(node, "raw_clock_callback");
      }
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      if (isZeroArgClockCallbackType(node.name.text, node.type)) {
        record(node, "raw_clock_callback");
      }
    }

    // 9. Hidden default via `?? systemClock` / `?? nodeMonotonicClock`
    if (
      !nextInType
      && ts.isBinaryExpression(node)
      && (node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
      && isHiddenClockDefaultExpr(node.right)
    ) {
      record(node, "hidden_clock_default");
    }

    // 10. Custom duplicate clock port interfaces (`interface X { now(): ... }` / `{ nowMs(): ... }`)
    //     outside the two canonical shared kernel definitions.
    if (ts.isMethodSignature(node)) {
      const methodName = propertyNameText(node.name);
      if (node.parameters.length === 0) {
        if (methodName === "now" && relFile !== CANONICAL_WALL_CLOCK_FILE) {
          record(node, "custom_now_port");
        } else if (methodName === "nowMs" && relFile !== CANONICAL_MONOTONIC_CLOCK_FILE) {
          record(node, "custom_now_port");
        }
      }
    }

    ts.forEachChild(node, (child) => { visit(child, nextInType, nextShadowed, nextDateAliases); });
  };
  visit(sf, false, EMPTY_SHADOWED, EMPTY_DATE_ALIASES);

  return violations;
}

describe("workspaces-43k2.76.13 (C12): domain ambient clock/pid/stdio & raw clock callback census", () => {
  it("positive controls: catches every forbidden ambient read, uncalled ref, raw clock callback, custom now() port, and hidden default while allowing canonical ports and 1-arg Date", () => {
    const plantedBad = `
      import { pid as myPid, hrtime as myHrtime, stderr } from "node:process";
      import { performance as perf } from "node:perf_hooks";
      type ClockFn = () => Date;
      export interface DuplicateWallPort { now(): string; }
      export interface DuplicateMonoPort { nowMs(): number; }
      export interface BadDeps {
        now?: () => number;
        clock: () => Instant;
        customNow: () => Date;
        nowIso?: () => string;
      }
      export function bad(
        deps: BadDeps,
        now: () => number = Date.now,
        fallbackClock = systemClock,
      ) {
        const a = new Date();
        const b = Date();
        const c = Date.now();
        const d = deps.now ?? Date.now;
        const e = perf.now();
        const f = performance.now();
        const g = process.hrtime.bigint();
        const h = process.pid;
        process.stdout.write("hi");
        stderr.write("err");
        const i = fallbackClock ?? nodeMonotonicClock;
        return { a, b, c, d, e, f, g, h, i, myPid, myHrtime, now };
      }
    `;
    const violations = scanDomainClockSource(plantedBad, "planted-bad.ts");
    const kinds = new Set(violations.map((v) => v.kind));

    expect(kinds.has("ambient_new_date"), "must catch new Date()").toBe(true);
    expect(kinds.has("ambient_date_call"), "must catch Date()").toBe(true);
    expect(kinds.has("ambient_date_now_call"), "must catch Date.now()").toBe(true);
    expect(kinds.has("ambient_date_now_ref"), "must catch uncalled ?? Date.now and = Date.now").toBe(true);
    expect(violations.filter((v) => v.kind === "ambient_date_now_ref").length).toBeGreaterThanOrEqual(2);
    expect(kinds.has("ambient_performance_now"), "must catch performance.now() / perf.now()").toBe(true);
    expect(kinds.has("ambient_process_hrtime"), "must catch process.hrtime / imported hrtime").toBe(true);
    expect(kinds.has("ambient_process_pid"), "must catch process.pid / imported pid").toBe(true);
    expect(kinds.has("ambient_process_stdio"), "must catch process.stdout.write / stderr.write").toBe(true);
    expect(kinds.has("raw_clock_callback"), "must catch raw zero-arg clock callbacks").toBe(true);
    expect(violations.filter((v) => v.kind === "raw_clock_callback").length).toBeGreaterThanOrEqual(5);
    expect(kinds.has("custom_now_port"), "must catch duplicate now()/nowMs() ports").toBe(true);
    expect(violations.filter((v) => v.kind === "custom_now_port").length).toBe(2);
    expect(kinds.has("hidden_clock_default"), "must catch hidden systemClock/nodeMonotonicClock defaults").toBe(true);

    const plantedGood = `
      import type { Clock, Instant } from "./time-values.js";
      import type { MonotonicClock } from "./monotonic-clock.js";
      export interface GoodDeps {
        readonly clock: Clock;
        readonly monotonicClock: MonotonicClock;
        readonly workingDirectory: () => string;
        readonly nextSeq: () => number;
      }
      export function good(deps: GoodDeps, rawIso: string, epochMs: number) {
        const at: Instant = deps.clock.now();
        const ms = Date.parse(at);
        const dt = new Date(epochMs);
        const utc = Date.UTC(2026, 0, 1);
        const elapsed = deps.monotonicClock.nowMs();
        // A local variable named process shadowing globalThis.process is not an ambient process.pid read.
        const process: { pid?: number } | null = null;
        const parsedPid = process?.pid;
        // Comments mentioning Date.now(), new Date(), process.pid, process.stderr.write are ignored.
        const doc = "Date.now() new Date() process.pid process.stderr.write";
        return { at, ms, dt, utc, elapsed, rawIso, doc, parsedPid, cwd: deps.workingDirectory(), seq: deps.nextSeq() };
      }
    `;
    expect(scanDomainClockSource(plantedGood, "planted-good.ts")).toEqual([]);

    // Canonical port files are allowed to declare Clock.now(), ProcessIdentity.now(), and MonotonicClock.nowMs()
    expect(scanDomainClockSource("export interface Clock { now(): Instant; }", CANONICAL_WALL_CLOCK_FILE)).toEqual([]);
    expect(scanDomainClockSource("export interface ProcessIdentity { readonly pid: number; now(): number; }", CANONICAL_WALL_CLOCK_FILE)).toEqual([]);
    expect(scanDomainClockSource("export interface MonotonicClock { nowMs(): number; }", CANONICAL_MONOTONIC_CLOCK_FILE)).toEqual([]);
    // Inline structural `{ pid: number; now: () => number }` outside time-values.ts is caught as raw_clock_callback
    expect(scanDomainClockSource("export interface BadIdentity { identity: { pid: number; now: () => number }; }", "bad-identity.ts").some((v) => v.kind === "raw_clock_callback")).toBe(true);

    // R134 F1 positive controls: Date alias forms (`const D = Date`, `globalThis.Date`, `global.Date`,
    // `globalThis["Date"]`, destructured `{ Date: D } = globalThis`, transitive `const D2 = D`, `{ now } = D`).
    const aliasedDateBad = `
      export function aliasDirect(): number { const D = Date; return D.now(); }
      export function aliasTransitive(): number { const D = Date; const D2 = D; return D2.now(); }
      export function aliasNewAndCall() { const D = Date; return [new D(), D()]; }
      export function aliasGlobalThis(): number { const D = globalThis.Date; return D.now(); }
      export function aliasGlobal(): number { const D = global.Date; return D.now(); }
      export function aliasBracket(): number { const D = globalThis["Date"]; return D.now(); }
      export function aliasDestructuredGlobal(): number { const { Date: D } = globalThis; return D.now(); }
      export function aliasDestructuredNow(): () => number { const D = Date; const { now } = D; return now; }
    `;
    const aliasViolations = scanDomainClockSource(aliasedDateBad, "aliased-date-bad.ts");
    expect(aliasViolations.filter((v) => v.kind === "ambient_date_now_call")).toHaveLength(6);
    expect(aliasViolations.filter((v) => v.kind === "ambient_new_date")).toHaveLength(1);
    expect(aliasViolations.filter((v) => v.kind === "ambient_date_call")).toHaveLength(1);
    expect(aliasViolations.filter((v) => v.kind === "ambient_date_now_ref")).toHaveLength(1);

    // R134 F1 negative controls: locally shadowed unrelated `Date` (parameter or local binding) is not an ambient read.
    const shadowedDateGood = `
      import type { ProcessIdentity } from "./time-values.js";
      export function shadowedParam(Date: ProcessIdentity): number {
        const D = Date;
        return D.now();
      }
      export function shadowedLocal(): number {
        const Date = { now: () => 42 };
        const D = Date;
        const { now } = D;
        return D.now() + now();
      }
      export function shadowedInnerAlias(fake: ProcessIdentity): number {
        const D = Date;
        const inner = (D: ProcessIdentity) => D.now();
        return inner(fake) + D.parse("2026-01-01T00:00:00.000Z");
      }
    `;
    expect(scanDomainClockSource(shadowedDateGood, "shadowed-date-good.ts")).toEqual([]);
  });

  it("residual 7-file canonical port proofs: ContextUsageStore (Clock), connectionsProjection (ProcessIdentity), and startup.ts wiring", () => {
    // 1. ContextUsageStore freshness boundary driven solely by injected fake Clock (far from wall clock)
    const sampledMs = Date.parse("2001-02-03T00:00:00.000Z");
    let nowMs = sampledMs + FRESHNESS_THRESHOLD_MS - 1;
    const sample = {
      context_window: { used_percentage: 42, remaining_percentage: 58, context_window_size: 200_000 },
      session_id: "sess-1",
      session_name: "dev@rig",
      sampled_at: timeTextOf("2001-02-03T00:00:00.000Z"),
    };
    const sources: ContextUsageSources = {
      getSidecarPath: (s) => `mem:${s}`,
      readSidecar: () => ({ ok: true, data: sample }),
      invalidateOccupantSidecar: () => undefined,
      readCodexThread: () => null,
      readLatestCodexTokenCount: () => null,
    };
    const store = new ContextUsageStore(
      new FakeContextUsageRecords(),
      { host: { homeDir: () => "/mem-home" }, stateDir: "/mem-state", clock: { now: () => instantOf(new Date(nowMs)) } },
      sources,
    );
    expect(store.normalizeSample(sample).fresh).toBe(true);
    nowMs = sampledMs + FRESHNESS_THRESHOLD_MS;
    expect(store.normalizeSample(sample).fresh).toBe(false);

    // 2. connectionsProjection stamps observedAt and pid from canonical ProcessIdentity
    const fixedMs = Date.parse("2001-02-03T04:05:06.000Z");
    const projected = connectionsProjection(
      { open: () => null },
      { exists: () => false, list: () => [], read: () => { throw new Error("ENOENT"); }, writeAtomic: () => undefined, mkdir: () => undefined, rename: () => undefined },
      NO_CREDENTIAL_FILES,
      { readOwnConfig: () => ({ ok: false, problem: "missing", message: "missing" }), ensureConfigDirectory: () => undefined, writeOwnConfig: () => ({ ok: true }), configExists: () => false },
      {},
      "/mem-home",
      null,
      undefined,
      undefined,
      { pid: 42424, now: () => fixedMs },
    );
    expect(projected.observedAt).toBe("2001-02-03T04:05:06.000Z");
    expect(projected.pid).toBe(42424);

    // 3. Composition root startup.ts wires canonical nodeProcessIdentity and systemClock (no raw Date.now callbacks)
    const startupSrc = readFileSync(fileURLToPath(new URL("../src/startup.ts", import.meta.url)), "utf8");
    expect(startupSrc).toMatch(/new TranscriptStore\(\{\s*processIdentity:\s*nodeProcessIdentity,/);
    expect(startupSrc).toMatch(/const contextUsageOpts = \{\s*clock:\s*systemClock,/);
    const psMatches = startupSrc.match(/new PsProjectionService\(\{[^}]*\}\)/g) ?? [];
    expect(psMatches.length).toBeGreaterThanOrEqual(2);
    for (const call of psMatches) {
      expect(call).toContain("clock: systemClock");
      expect(call).not.toContain("Date.now");
    }
  });

  it("zero ambient clock/pid/stdio reads, uncalled Date.now refs, raw clock callbacks, custom now() ports, or hidden clock defaults anywhere in packages/daemon/src/domain/", () => {
    const files = collectDomainTsFiles(DOMAIN_ROOT);
    expect(files.length, "census must scan the entire domain tree").toBeGreaterThan(800);

    const allViolations: DomainClockViolation[] = [];
    const violatingFiles: Set<string> = new Set();

    for (const abs of files) {
      const rel = path.relative(DOMAIN_ROOT, abs).split(path.sep).join("/");
      const src = readFileSync(abs, "utf8");
      const found = scanDomainClockSource(src, rel);
      if (found.length > 0) {
        violatingFiles.add(rel);
        allViolations.push(...found);
      }
    }

    const byKind: Record<string, number> = {};
    for (const v of allViolations) {
      byKind[v.kind] = (byKind[v.kind] ?? 0) + 1;
    }

    // Print population total on every run (required by C12 spec).
    console.log(
      `[domain-ambient-clock-census] population ${String(files.length)} domain .ts files; `
      + `${String(allViolations.length)} violation(s) across ${String(violatingFiles.size)} file(s) `
      + `(${JSON.stringify(byKind)})`,
    );

    const formatted = allViolations.map((v) => `${v.file}:${String(v.line)} [${v.kind}] ${v.snippet}`);
    expect(formatted).toEqual([]);
  });
});
