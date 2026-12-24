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

const DAEMON_ROOT = fileURLToPath(new URL("..", import.meta.url));
const DOMAIN_ROOT = fileURLToPath(new URL("../src/domain/", import.meta.url));
const PROCESS_SPECIFIERS = new Set(["node:process", "process"]);

function loadDaemonCompilerOptions(): { options: ts.CompilerOptions; fileNames: string[] } {
  const configPath = path.join(DAEMON_ROOT, "tsconfig.json");
  const read = ts.readConfigFile(configPath, (p) => ts.sys.readFile(p));
  if (read.error) {
    throw new Error(`Failed to read ${configPath}: ${ts.flattenDiagnosticMessageText(read.error.messageText, "\n")}`);
  }
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, DAEMON_ROOT);
  return {
    options: { ...parsed.options, noEmit: true },
    fileNames: parsed.fileNames,
  };
}

let cachedDaemonConfig: { options: ts.CompilerOptions; fileNames: string[] } | null = null;
function getDaemonCompilerConfig(): { options: ts.CompilerOptions; fileNames: string[] } {
  cachedDaemonConfig ??= loadDaemonCompilerOptions();
  return cachedDaemonConfig;
}

const cachedLibSourceFiles: Map<string, ts.SourceFile> = new Map();
let cachedVirtualProgram: ts.Program | undefined;

function createVirtualDomainProgram(virtualAbsPath: string, source: string): {
  program: ts.Program;
  checker: ts.TypeChecker;
  sourceFile: ts.SourceFile;
} {
  const { options } = getDaemonCompilerConfig();
  const baseHost = ts.createCompilerHost(options, true);
  const virtualNorm = path.resolve(virtualAbsPath);
  const virtualSf = ts.createSourceFile(virtualNorm, source, options.target ?? ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists(fileName: string): boolean {
      return path.resolve(fileName) === virtualNorm || baseHost.fileExists(fileName);
    },
    readFile(fileName: string): string | undefined {
      return path.resolve(fileName) === virtualNorm ? source : baseHost.readFile(fileName);
    },
    getSourceFile(fileName: string, languageVersionOrOptions: ts.ScriptTarget | ts.CreateSourceFileOptions, onError?: (message: string) => void, shouldCreateNewSourceFile?: boolean): ts.SourceFile | undefined {
      const resolved = path.resolve(fileName);
      if (resolved === virtualNorm) return virtualSf;
      if (resolved.endsWith(".d.ts")) {
        const hit = cachedLibSourceFiles.get(resolved);
        if (hit) return hit;
        const sf = baseHost.getSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
        if (sf) cachedLibSourceFiles.set(resolved, sf);
        return sf;
      }
      return baseHost.getSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
    },
  };
  const program = ts.createProgram({
    rootNames: [virtualNorm],
    options,
    host,
    ...(cachedVirtualProgram !== undefined ? { oldProgram: cachedVirtualProgram } : {}),
  });
  cachedVirtualProgram = program;
  const sourceFile = program.getSourceFile(virtualNorm);
  if (!sourceFile) {
    throw new Error(`Virtual source file not found in program: ${virtualNorm}`);
  }
  return { program, checker: program.getTypeChecker(), sourceFile };
}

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

function isStringKey(expr: ts.Expression | undefined, target: string, checker?: ts.TypeChecker): boolean {
  if (expr === undefined) return false;
  const inner = unwrapExpr(expr);
  if (ts.isStringLiteralLike(inner) && inner.text === target) return true;
  if (checker) {
    const t = checker.getTypeAtLocation(inner);
    if (t.isStringLiteral() && t.value === target) return true;
  }
  return false;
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

function isFromDefaultLib(decl: ts.Declaration, program: ts.Program): boolean {
  const sf = decl.getSourceFile();
  return sf.isDeclarationFile && program.isSourceFileDefaultLibrary(sf);
}

function isFromDefaultLibOrNodeTypes(decl: ts.Declaration, program: ts.Program): boolean {
  const sf = decl.getSourceFile();
  if (!sf.isDeclarationFile) return false;
  return program.isSourceFileDefaultLibrary(sf)
    || sf.fileName.replace(/\\/g, "/").includes("/@types/node/");
}

function resolveAliasedSymbol(symbol: ts.Symbol | undefined, checker: ts.TypeChecker): ts.Symbol | undefined {
  if (!symbol) return undefined;
  if ((symbol.flags & ts.SymbolFlags.Alias) !== 0) {
    try {
      return checker.getAliasedSymbol(symbol);
    } catch {
      return symbol;
    }
  }
  return symbol;
}

function matchesAmbientInterfaceType(
  type: ts.Type,
  targetName: string,
  declPredicate: (decl: ts.Declaration, program: ts.Program) => boolean,
  program: ts.Program,
  seen: Set<ts.Type> = new Set(),
): boolean {
  if (seen.has(type)) return false;
  seen.add(type);
  if (type.isUnionOrIntersection()) {
    return type.types.some((member) => matchesAmbientInterfaceType(member, targetName, declPredicate, program, seen));
  }
  const sym = type.getSymbol() ?? type.aliasSymbol;
  if (sym?.name === targetName && sym.declarations?.some((d) => declPredicate(d, program))) {
    return true;
  }
  return false;
}

function isGlobalDateType(type: ts.Type, program: ts.Program): boolean {
  return matchesAmbientInterfaceType(type, "DateConstructor", isFromDefaultLib, program);
}

function isGlobalPerformanceType(type: ts.Type, program: ts.Program): boolean {
  return matchesAmbientInterfaceType(type, "Performance", isFromDefaultLibOrNodeTypes, program);
}

function isGlobalProcessType(type: ts.Type, program: ts.Program): boolean {
  return matchesAmbientInterfaceType(type, "Process", isFromDefaultLibOrNodeTypes, program);
}

function isGlobalProcessStdioType(type: ts.Type, program: ts.Program): boolean {
  return matchesAmbientInterfaceType(type, "WriteStream", isFromDefaultLibOrNodeTypes, program);
}

function isGlobalDateExpr(expr: ts.Expression, checker: ts.TypeChecker, program: ts.Program): boolean {
  const inner = unwrapExpr(expr);
  const sym = resolveAliasedSymbol(checker.getSymbolAtLocation(inner), checker);
  if (sym?.name === "Date" && sym.declarations?.some((d) => isFromDefaultLib(d, program))) {
    return true;
  }
  return isGlobalDateType(checker.getTypeAtLocation(inner), program);
}

function isGlobalPerformanceExpr(expr: ts.Expression, checker: ts.TypeChecker, program: ts.Program): boolean {
  const inner = unwrapExpr(expr);
  const sym = resolveAliasedSymbol(checker.getSymbolAtLocation(inner), checker);
  if (sym?.name === "performance" && sym.declarations?.some((d) => isFromDefaultLibOrNodeTypes(d, program))) {
    return true;
  }
  return isGlobalPerformanceType(checker.getTypeAtLocation(inner), program);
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

function isGlobalProcessExpr(expr: ts.Expression, checker: ts.TypeChecker, program: ts.Program): boolean {
  const inner = unwrapExpr(expr);
  if (isModuleImportCall(inner, PROCESS_SPECIFIERS)) return true;
  const sym = resolveAliasedSymbol(checker.getSymbolAtLocation(inner), checker);
  if (
    sym
    && (sym.name === "process" || sym.name === "\"node:process\"" || sym.name === "\"process\"")
    && sym.declarations?.some((d) => isFromDefaultLibOrNodeTypes(d, program))
  ) {
    return true;
  }
  return isGlobalProcessType(checker.getTypeAtLocation(inner), program);
}

function isPropertyNamed(
  node: ts.Node,
  target: string,
  checker?: ts.TypeChecker,
): node is ts.PropertyAccessExpression | ts.ElementAccessExpression {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === target;
  if (ts.isElementAccessExpression(node)) return isStringKey(node.argumentExpression, target, checker);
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
 * TypeScript AST + TypeChecker scanner for ambient clock/pid/stdio reads, uncalled Date.now
 * references, raw zero-arg clock callbacks, duplicate custom now() ports, and hidden clock defaults.
 *
 * Uses ts.TypeChecker symbol/type resolution so every binding form (`const D = Date`, `for`,
 * `for..of`, destructuring, globalThis/global aliases, expressions) is caught and local shadowing
 * of unrelated values is respected by construction.
 */
export function scanDomainSourceFile(
  sf: ts.SourceFile,
  relFile: string,
  checker: ts.TypeChecker,
  program: ts.Program,
): DomainClockViolation[] {
  const violations: DomainClockViolation[] = [];
  const directStdioSymbols: Set<ts.Symbol> = new Set();

  const record = (node: ts.Node, kind: DomainClockViolationKind): void => {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    const snippet = node.getText(sf).replace(/\s+/g, " ").slice(0, 120);
    violations.push({ file: relFile, line: line + 1, kind, snippet });
  };

  // Pass 1: collect direct named imports of pid/hrtime/stdout/stderr from node:process.
  const collectImports = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node)
      && node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword
      && ts.isStringLiteral(node.moduleSpecifier)
      && PROCESS_SPECIFIERS.has(node.moduleSpecifier.text)
      && node.importClause?.namedBindings
      && ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const el of node.importClause.namedBindings.elements) {
        if (el.isTypeOnly) continue;
        const imported = (el.propertyName ?? el.name).text;
        if (imported === "pid") {
          record(el, "ambient_process_pid");
        } else if (imported === "hrtime") {
          record(el, "ambient_process_hrtime");
        } else if (imported === "stdout" || imported === "stderr") {
          const sym = checker.getSymbolAtLocation(el.name);
          if (sym) directStdioSymbols.add(sym);
        }
      }
    }
    ts.forEachChild(node, collectImports);
  };
  collectImports(sf);

  // Pass 2: walk AST with TypeChecker symbol/type resolution for all forbidden forms.
  const visit = (node: ts.Node, inType: boolean): void => {
    const nextInType = inType || ts.isTypeNode(node);

    // 0. Destructuring from ambient DateConstructor / Performance / Process
    //    (covers `const { now } = Date`, `for (const { now } of [Date])`, `const { pid } = process`, etc.)
    if (!nextInType && ts.isObjectBindingPattern(node)) {
      const patternType = checker.getTypeAtLocation(node);
      if (isGlobalDateType(patternType, program)) {
        for (const el of node.elements) {
          const key = el.propertyName ? propertyNameText(el.propertyName) : (ts.isIdentifier(el.name) ? el.name.text : null);
          if (key === "now") record(el, "ambient_date_now_ref");
        }
      } else if (isGlobalPerformanceType(patternType, program)) {
        for (const el of node.elements) {
          const key = el.propertyName ? propertyNameText(el.propertyName) : (ts.isIdentifier(el.name) ? el.name.text : null);
          if (key === "now") record(el, "ambient_performance_now");
        }
      } else if (isGlobalProcessType(patternType, program)) {
        for (const el of node.elements) {
          const key = el.propertyName ? propertyNameText(el.propertyName) : (ts.isIdentifier(el.name) ? el.name.text : null);
          if (key === "pid") record(el, "ambient_process_pid");
          else if (key === "hrtime") record(el, "ambient_process_hrtime");
          else if ((key === "stdout" || key === "stderr") && ts.isIdentifier(el.name)) {
            const sym = checker.getSymbolAtLocation(el.name);
            if (sym) directStdioSymbols.add(sym);
          }
        }
      }
    }

    // 0b. Variable aliasing `const err = process.stderr` / `const out = process.stdout`
    if (
      !nextInType
      && ts.isVariableDeclaration(node)
      && ts.isIdentifier(node.name)
      && node.initializer
    ) {
      const init = unwrapExpr(node.initializer);
      if ((isPropertyNamed(init, "stdout") || isPropertyNamed(init, "stderr")) && isGlobalProcessExpr(init.expression, checker, program)) {
        const sym = checker.getSymbolAtLocation(node.name);
        if (sym) directStdioSymbols.add(sym);
      }
    }

    // 1. new Date() (0-arg) — including any aliased/loop/expression DateConstructor
    if (!nextInType && ts.isNewExpression(node) && isGlobalDateExpr(node.expression, checker, program)) {
      const argCount = node.arguments ? node.arguments.length : 0;
      if (argCount === 0) {
        record(node, "ambient_new_date");
      }
    }

    // 2. Date() (0-arg call) — including any aliased/loop/expression DateConstructor
    if (!nextInType && ts.isCallExpression(node) && isGlobalDateExpr(node.expression, checker, program) && node.arguments.length === 0) {
      record(node, "ambient_date_call");
    }

    // 3. Date.now() call AND bare uncalled Date.now reference (`?? Date.now`, `= Date.now`, `D.now()`, etc.)
    if (
      !nextInType
      && isPropertyNamed(node, "now", checker)
      && isGlobalDateExpr(node.expression, checker, program)
    ) {
      if (ts.isCallExpression(node.parent) && node.parent.expression === node) {
        record(node.parent, "ambient_date_now_call");
      } else {
        record(node, "ambient_date_now_ref");
      }
    }

    // 4. performance.now() or bare performance.now reference (any alias/loop/expression)
    if (
      !nextInType
      && isPropertyNamed(node, "now", checker)
      && isGlobalPerformanceExpr(node.expression, checker, program)
    ) {
      record(ts.isCallExpression(node.parent) && node.parent.expression === node ? node.parent : node, "ambient_performance_now");
    }

    // 5. process.hrtime / process.hrtime.bigint()
    if (
      !nextInType
      && isPropertyNamed(node, "hrtime", checker)
      && isGlobalProcessExpr(node.expression, checker, program)
    ) {
      record(node, "ambient_process_hrtime");
    }

    // 6. process.pid
    if (
      !nextInType
      && isPropertyNamed(node, "pid", checker)
      && isGlobalProcessExpr(node.expression, checker, program)
    ) {
      record(node, "ambient_process_pid");
    }

    // 7. process.stdout.write / process.stderr.write (and aliased stdout.write / stderr.write)
    if (!nextInType && isPropertyNamed(node, "write", checker)) {
      const target = unwrapExpr(node.expression);
      const targetSym = ts.isIdentifier(target) ? checker.getSymbolAtLocation(target) : undefined;
      const isDirectStdio = targetSym !== undefined && directStdioSymbols.has(targetSym);
      const isTypedStdio = isGlobalProcessStdioType(checker.getTypeAtLocation(target), program);
      const isProcessStdio =
        (isPropertyNamed(target, "stdout", checker) || isPropertyNamed(target, "stderr", checker))
        && isGlobalProcessExpr(target.expression, checker, program);
      if (isDirectStdio || isTypedStdio || isProcessStdio) {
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

    ts.forEachChild(node, (child) => { visit(child, nextInType); });
  };
  visit(sf, false);

  return violations;
}

export function scanDomainClockSource(source: string, relFile: string): DomainClockViolation[] {
  const virtualPath = path.join(DOMAIN_ROOT, relFile);
  const { program, checker, sourceFile } = createVirtualDomainProgram(virtualPath, source);
  return scanDomainSourceFile(sourceFile, relFile, checker, program);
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

    // R134 F1 + R134b F1 positive controls: Date alias forms (`const D = Date`, `globalThis.Date`, `global.Date`,
    // `globalThis["Date"]`, destructured `{ Date: D } = globalThis`, transitive `const D2 = D`, `{ now } = D`,
    // `for (const D = Date; ...) D.now()`, `for (const D of [Date]) D.now()`, `for (const { now } of [Date])`,
    // plus loop-bound `performance` and `process`).
    const aliasedDateBad = `
      import * as procNs from "node:process";
      export function aliasDirect(): number { const D = Date; return D.now(); }
      export function aliasTransitive(): number { const D = Date; const D2 = D; return D2.now(); }
      export function aliasNewAndCall() { const D = Date; return [new D(), D()]; }
      export function aliasGlobalThis(): number { const D = globalThis.Date; return D.now(); }
      export function aliasGlobal(): number { const D = global.Date; return D.now(); }
      export function aliasBracket(): number { const D = globalThis["Date"]; return D.now(); }
      export function aliasDestructuredGlobal(): number { const { Date: D } = globalThis; return D.now(); }
      export function aliasDestructuredNow(): () => number { const D = Date; const { now } = D; return now; }
      export function aliasForLoop(): number {
        for (const D = Date; ; ) { return D.now(); }
      }
      export function aliasForOfLoop(): number {
        for (const D of [Date]) { return D.now(); }
        return 0;
      }
      export function aliasForOfDestructuredNow(): (() => number) | undefined {
        for (const { now } of [Date]) { return now; }
        return undefined;
      }
      export function aliasForOfPerfAndProcess(): number {
        let out = 0;
        for (const P of [performance]) { out += P.now(); }
        for (const p of [process]) { out += p.pid; }
        for (const err of [procNs.stderr]) { err.write("x"); }
        const k = "now";
        out += Date[k]();
        return out + procNs.pid;
      }
    `;
    const aliasViolations = scanDomainClockSource(aliasedDateBad, "aliased-date-bad.ts");
    expect(aliasViolations.filter((v) => v.kind === "ambient_date_now_call")).toHaveLength(9);
    expect(aliasViolations.filter((v) => v.kind === "ambient_new_date")).toHaveLength(1);
    expect(aliasViolations.filter((v) => v.kind === "ambient_date_call")).toHaveLength(1);
    expect(aliasViolations.filter((v) => v.kind === "ambient_date_now_ref")).toHaveLength(2);
    expect(aliasViolations.filter((v) => v.kind === "ambient_performance_now")).toHaveLength(1);
    expect(aliasViolations.filter((v) => v.kind === "ambient_process_pid")).toHaveLength(2);
    expect(aliasViolations.filter((v) => v.kind === "ambient_process_stdio")).toHaveLength(1);

    // R134 F1 + R134b F1 negative controls: locally shadowed unrelated `Date` (parameter, local binding,
    // inner alias shadow, and `for-of` loop binding of an unrelated object shadowing an outer `const D = Date`).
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
      export function shadowedForOfOverOuterAlias(): number {
        const D = Date;
        let total = D.parse("2026-01-01T00:00:00.000Z");
        for (const D of [{ now: () => 42 }]) {
          total += D.now();
        }
        return total;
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
      lookForCodexThread: () => ({ kind: "absent" }),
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

    const { options, fileNames } = getDaemonCompilerConfig();
    const rootSet = new Set([...fileNames.map((f) => path.resolve(f)), ...files.map((f) => path.resolve(f))]);
    const program = ts.createProgram({ rootNames: [...rootSet], options });
    const checker = program.getTypeChecker();

    const allViolations: DomainClockViolation[] = [];
    const violatingFiles: Set<string> = new Set();

    for (const abs of files) {
      const rel = path.relative(DOMAIN_ROOT, abs).split(path.sep).join("/");
      const sf = program.getSourceFile(path.resolve(abs));
      if (!sf) {
        throw new Error(`Domain file missing from TypeScript program: ${rel}`);
      }
      const found = scanDomainSourceFile(sf, rel, checker, program);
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
  }, 120_000);   // compiles the whole daemon: 7 to 9 s alone, over the 20 s default on a loaded host (workspaces-92b7n)
});
