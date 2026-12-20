// workspaces-cmkn: a terminal-class verb whose request the daemon refuses (401; since workspaces-06u5 the peer-trust gate's 403) printed only the body's `error`
// ("outside_tailnet") in human output, while the body carries `what_to_do`, the hosts.yaml credentials hint; --json showed it.
// Since workspaces-06u5 no request carries a token, and this refusal is what a user outside the tailnet sees. Each row runs the verb
// through the real DaemonClient into the daemon's real peer-trust gate from an address outside the tailnet, so the body is the
// producer's own; each row asserts the hint follows the verb's own line.
// Scope (CoS, 2026-11-27, option B): the terminal-class verbs; the operator-class paths are a follow-up bead.
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { DaemonClient } from "../src/client.js";
import { askCommand } from "../src/commands/ask.js";
import { captureCommand } from "../src/commands/capture.js";
import { compactCommand } from "../src/commands/compact.js";
import { contextCommand } from "../src/commands/context.js";
import { reconcileSessionCommand } from "../src/commands/reconcile-session.js";
import { seatCommand } from "../src/commands/seat.js";
import { sendCommand, type SendDeps } from "../src/commands/send.js";
import { walkCommand, type WalkDeps } from "../src/commands/walk.js";
import { peerTrustGateMiddleware } from "../../daemon/src/middleware/peer-trust-gate.js";
import type { StatusDeps } from "../src/commands/status.js";
import { refusalHintLine } from "../src/daemon-refusal.js";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { censusTimeout } from "../../daemon/test/helpers/wait-timeout.js";
import { must } from "./helpers/must.js";

function isDaemonMethod(source: string, owner: string | undefined, method: string | undefined): boolean {
  return owner === "DaemonClient" &&
    ((source === "packages/cli/src/client.ts" && /^(get|getText|post|postText|postExpectText|put|delete|homeFetch)$/.test(method ?? "")) ||
     (source === "packages/tui/src/daemon-client.ts" && method !== "constructor"));
}
function isRemoteDaemonOp(source: string, method: string | undefined): boolean {
  return source === "packages/cli/src/remote-host-ops.ts" && method === "runRemoteHttpOp";
}

/** Reviewed non-daemon external /api origins allowed on stored fetch callbacks (workspaces-cw6k).
 *  Keys are canonical WHATWG URL.origin strings; every entry must be matched by live production source (stale ratchet). */
const KNOWN_NON_DAEMON_API_ORIGINS: Record<string, string> = {
  "https://openrouter.ai": "Jev advisory classifier endpoint (packages/cli/src/commands/project-jev.ts)",
};

interface DaemonCallsResult { files: Set<string>; sites: Map<string, number>; matchedNonDaemonOrigins: Set<string> }
type ProgramOriginEvaluator = (knownNonDaemonOrigins: ReadonlySet<string>) => DaemonCallsResult;
const parsedConfigsCache: Map<string, ts.ParsedCommandLine[]> = new Map();
const baseProgramCache: Map<string, ts.Program> = new Map();
const programCache: Map<string, ts.Program> = new Map();
const programEvaluatorCache: Map<string, ProgramOriginEvaluator> = new Map();
const daemonCallsCache: Map<string, DaemonCallsResult> = new Map();

/** Resolve calls by their declaration, including aliases and callback parameters. */
function daemonCalls(
  root: string,
  extraFile?: string,
  overlay?: { file: string; text: string },
  options?: { knownNonDaemonOrigins?: ReadonlySet<string> },
): DaemonCallsResult {
  const knownNonDaemonOrigins = options?.knownNonDaemonOrigins ?? new Set(Object.keys(KNOWN_NON_DAEMON_API_ORIGINS));
  const programKey = JSON.stringify([root, extraFile ?? "", overlay?.file ?? "", overlay?.text ?? ""]);
  const resultKey = JSON.stringify([programKey, [...knownNonDaemonOrigins].sort()]);
  const cachedResult = daemonCallsCache.get(resultKey);
  if (cachedResult) return cachedResult;
  let evaluate = programEvaluatorCache.get(programKey);
  if (!evaluate) {
    evaluate = buildProgramEvaluator(root, extraFile, overlay, programKey);
    programEvaluatorCache.set(programKey, evaluate);
  }
  const result = evaluate(knownNonDaemonOrigins);
  daemonCallsCache.set(resultKey, result);
  return result;
}

/** Build the TypeScript program and origin-independent call graph once per (root, extraFile, overlay) key (workspaces-94097).
 *  Synthetic fixture and single-file overlay tests scope roots and scanFiles to the target file(s) plus the three anchor
 *  declarations while reusing baseProgram's parsed SourceFiles; full-tree production calls still scan all cli/tui src files. */
function buildProgramEvaluator(
  root: string,
  extraFile: string | undefined,
  overlay: { file: string; text: string } | undefined,
  programKey: string,
): ProgramOriginEvaluator {
  let parsed = parsedConfigsCache.get(root);
  if (!parsed) {
    const configs = ["packages/cli/tsconfig.json", "packages/tui/tsconfig.json"];
    parsed = configs.map((file) => {
      const config = ts.readConfigFile(path.join(root, file), (configFile) => ts.sys.readFile(configFile));
      if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
      const result = ts.parseJsonConfigFileContent(config.config, ts.sys, path.dirname(path.join(root, file)));
      if (result.errors.length) throw new Error(result.errors.map((error) => ts.flattenDiagnosticMessageText(error.messageText, "\n")).join("\n"));
      return result;
    });
    parsedConfigsCache.set(root, parsed);
  }
  const compilerOptions = must(parsed[0], "parsed cli tsconfig").options;
  let baseProgram = baseProgramCache.get(root);
  if (!baseProgram) {
    const baseRootNames = [...new Set(parsed.flatMap((p) => p.fileNames))];
    const baseHost = ts.createCompilerHost(compilerOptions);
    baseProgram = ts.createProgram(baseRootNames, compilerOptions, baseHost);
    baseProgramCache.set(root, baseProgram);
    programCache.set(JSON.stringify([root, "", "", ""]), baseProgram);
  }
  const scoped = extraFile !== undefined || overlay !== undefined;
  let program = programCache.get(programKey);
  if (!program) {
    const rootNames = scoped
      ? [...new Set([
          ...(extraFile ? [path.join(root, extraFile)] : []),
          ...(overlay ? [path.join(root, overlay.file)] : []),
          path.join(root, "packages/cli/src/client.ts"),
          path.join(root, "packages/tui/src/daemon-client.ts"),
          path.join(root, "packages/cli/src/host-registry.ts"),
        ])]
      : [...new Set(parsed.flatMap((p) => p.fileNames))];
    const host = ts.createCompilerHost(compilerOptions);
    const readFile = host.readFile.bind(host);
    const overlayAbs = overlay ? path.resolve(root, overlay.file) : null;
    host.readFile = (file) => overlay && overlayAbs !== null && path.resolve(file) === overlayAbs ? overlay.text : readFile(file);
    const origGetSourceFile = host.getSourceFile.bind(host);
    host.getSourceFile = (fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile) => {
      if (!shouldCreateNewSourceFile && path.resolve(fileName) !== overlayAbs) {
        const reused = baseProgram.getSourceFile(fileName);
        if (reused) return reused;
      }
      return origGetSourceFile(fileName, languageVersionOrOptions, onError, shouldCreateNewSourceFile);
    };
    program = ts.createProgram(rootNames, compilerOptions, host, baseProgram);
    programCache.set(programKey, program);
  }
  const checker = program.getTypeChecker();
  const daemonFile = program.getSourceFile(path.join(root, "packages/cli/src/client.ts"));
  const daemonClass = daemonFile?.statements.find((node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === "DaemonClient");
  if (!daemonClass?.name) throw new Error("DaemonClient declaration was not found");
  const daemonSymbol = checker.getSymbolAtLocation(daemonClass.name);
  if (!daemonSymbol) throw new Error("DaemonClient type could not be resolved");
  const daemonType = checker.getDeclaredTypeOfSymbol(daemonSymbol);
  const tuiDaemonFile = program.getSourceFile(path.join(root, "packages/tui/src/daemon-client.ts"));
  const tuiDaemonClass = tuiDaemonFile?.statements.find((node): node is ts.ClassDeclaration => ts.isClassDeclaration(node) && node.name?.text === "DaemonClient");
  const tuiDaemonSymbol = tuiDaemonClass?.name ? checker.getSymbolAtLocation(tuiDaemonClass.name) : undefined;
  const tuiDaemonType = tuiDaemonSymbol ? checker.getDeclaredTypeOfSymbol(tuiDaemonSymbol) : undefined;
  const hostRegistryFile = program.getSourceFile(path.join(root, "packages/cli/src/host-registry.ts"));
  const httpHostEntryDecl = hostRegistryFile?.statements.find((node): node is ts.InterfaceDeclaration => ts.isInterfaceDeclaration(node) && node.name.text === "HttpHostEntry");
  const httpHostEntrySymbol = httpHostEntryDecl ? checker.getSymbolAtLocation(httpHostEntryDecl.name) : undefined;
  const httpHostEntryType = httpHostEntrySymbol ? checker.getDeclaredTypeOfSymbol(httpHostEntrySymbol) : undefined;
  const extraDirPrefix = extraFile !== undefined ? `${path.posix.dirname(extraFile)}/` : null;
  const overlayRel = overlay ? overlay.file.split(path.sep).join("/") : null;
  const scanFiles = program.getSourceFiles().filter((file) => {
    if (file.isDeclarationFile) return false;
    const relative = path.relative(root, file.fileName).split(path.sep).join("/");
    if (scoped) {
      return (extraDirPrefix !== null && relative.startsWith(extraDirPrefix)) || (overlayRel !== null && relative === overlayRel);
    }
    return /^packages\/(cli|tui)\/src\//.test(relative);
  });
  const homeFetchAliases: Set<ts.Symbol> = new Set();
  for (const file of scanFiles) {
    const collectAliases = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer &&
          ts.isCallExpression(node.initializer) && ts.isPropertyAccessExpression(node.initializer.expression) &&
          node.initializer.expression.name.text === "homeFetch") {
        const symbol = checker.getSymbolAtLocation(node.name);
        if (symbol) homeFetchAliases.add(symbol);
      }
      ts.forEachChild(node, collectAliases);
    };
    collectAliases(file);
  }
  // Track callback identities, not identifier spelling: a stored field or alias
  // inherits an explicitly injected fetch (or a DaemonClient homeFetch).
  const storedFetch: Set<ts.Symbol> = new Set();
  const assignments: { target: ts.Symbol; value: ts.Node }[] = [];
  const symbolOf = (node: ts.Node): ts.Symbol | undefined => {
    if (ts.isPropertyAccessExpression(node)) return checker.getSymbolAtLocation(node.name);
    if (ts.isIdentifier(node)) return checker.getSymbolAtLocation(node);
    return undefined;
  };
  const hasFetchType = (node: ts.Node, visited = new Set<ts.Node>()): boolean => {
    if (visited.has(node)) return false;
    visited.add(node);
    if (ts.isTypeQueryNode(node) && node.exprName.getText() === "fetch") return true;
    if (ts.isParenthesizedTypeNode(node)) return hasFetchType(node.type, visited);
    if (ts.isUnionTypeNode(node)) return node.types.some((type) => hasFetchType(type, visited));
    if (ts.isTypeReferenceNode(node)) {
      const declaration = checker.getSymbolAtLocation(node.typeName)?.declarations?.find(ts.isTypeAliasDeclaration);
      return !!declaration && declaration.getSourceFile() === node.getSourceFile() && hasFetchType(declaration.type, visited);
    }
    return false;
  };
  const getDeclName = (decl: ts.SignatureDeclaration | ts.JSDocSignature): string | undefined =>
    (ts.isFunctionDeclaration(decl) || ts.isFunctionExpression(decl) || ts.isMethodDeclaration(decl) ||
      ts.isMethodSignature(decl) || ts.isGetAccessorDeclaration(decl) || ts.isSetAccessorDeclaration(decl)
      ? decl.name?.getText()
      : undefined);
  const parentOf = (n: ts.Node): ts.Node | undefined => (ts.isSourceFile(n) ? undefined : n.parent);
  for (const file of scanFiles) {
    const collect = (node: ts.Node): void => {
      if (ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) {
        const target = symbolOf(node.name);
        const initializer = ts.isPropertySignature(node) ? undefined : node.initializer;
        if (target && ((node.type && hasFetchType(node.type)) || (initializer &&
            ts.isIdentifier(initializer) && initializer.text === "fetch" &&
            checker.getSymbolAtLocation(initializer)?.declarations?.some((declaration) => declaration.getSourceFile().isDeclarationFile)))) storedFetch.add(target);
        if (target && initializer) assignments.push({ target, value: initializer });
      }
      if (ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent) && ts.isIdentifier(node.name)) {
        const owner = node.parent.parent;
        const propertyName = node.propertyName ?? node.name;
        if ((ts.isParameter(owner) || ts.isVariableDeclaration(owner)) && ts.isIdentifier(propertyName)) {
          const property = checker.getPropertyOfType(checker.getTypeAtLocation(owner), propertyName.text);
          const target = symbolOf(node.name);
          if (target && property?.declarations?.some((declaration) =>
            ts.isPropertySignature(declaration) && declaration.type !== undefined && hasFetchType(declaration.type))) storedFetch.add(target);
        }
      }
      if (ts.isBindingElement(node) && ts.isArrayBindingPattern(node.parent) && ts.isIdentifier(node.name)) {
        const owner = node.parent.parent;
        const index = node.parent.elements.indexOf(node);
        const target = symbolOf(node.name);
        if (target && (ts.isParameter(owner) || ts.isVariableDeclaration(owner))) {
          const isFetchElement = (type: ts.TypeNode | undefined): boolean => {
            if (!type) return false;
            if (ts.isArrayTypeNode(type)) return hasFetchType(type.elementType);
            if (!ts.isTupleTypeNode(type)) return false;
            const element = type.elements[index];
            return !!element && hasFetchType(ts.isNamedTupleMember(element) ? element.type : element);
          };
          if (isFetchElement(owner.type)) storedFetch.add(target);
          if (owner.initializer && ts.isIdentifier(owner.initializer)) {
            const source = symbolOf(owner.initializer)?.valueDeclaration;
            if (source && (ts.isParameter(source) || ts.isVariableDeclaration(source)) && isFetchElement(source.type)) storedFetch.add(target);
          }
          if (owner.initializer && ts.isArrayLiteralExpression(owner.initializer)) {
            const value = owner.initializer.elements[index];
            if (value) assignments.push({ target, value });
          }
        }
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const target = symbolOf(node.left);
        if (target) assignments.push({ target, value: node.right });
      }
      ts.forEachChild(node, collect);
    };
    collect(file);
  }
  // A directly injected DaemonClient.homeFetch may cross one module boundary.
  // Mark the receiving parameter using the resolved declarations, not its name.
  const daemonInjected: Set<ts.Symbol> = new Set();
  const daemonBaseParameters: Set<ts.Symbol> = new Set();
  for (const file of scanFiles) {
    const collectInjections = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const target = checker.getResolvedSignature(node)?.declaration;
        if (target && ts.isFunctionLike(target)) {
          node.arguments.forEach((argument, index) => {
            if (!ts.isCallExpression(argument)) return;
            const supplied = checker.getResolvedSignature(argument)?.declaration;
            const owner = supplied?.parent;
            const source = supplied ? path.relative(root, supplied.getSourceFile().fileName).split(path.sep).join("/") : "";
            const method = supplied ? getDeclName(supplied) : undefined;
            if (!isDaemonMethod(source, owner && ts.isClassDeclaration(owner) ? owner.name?.text : undefined, method) || method !== "homeFetch") return;
            const parameter = target.parameters[index];
            const symbol = parameter && symbolOf(parameter.name);
            if (symbol) { daemonInjected.add(symbol); storedFetch.add(symbol); }
            const receiver = ts.isPropertyAccessExpression(argument.expression) ? symbolOf(argument.expression.expression) : undefined;
            const declaration = receiver?.valueDeclaration;
            const constructor = declaration && ts.isVariableDeclaration(declaration) && declaration.initializer && ts.isNewExpression(declaration.initializer)
              ? declaration.initializer : undefined;
            const base = constructor?.arguments?.[0];
            if (base) node.arguments.forEach((actual, argumentIndex) => {
              const same = symbolOf(base) !== undefined && symbolOf(base) === symbolOf(actual);
              const literal = ts.isStringLiteral(base) && ts.isStringLiteral(actual) && base.text === actual.text;
              const targetParameter = target.parameters[argumentIndex];
              const baseSymbol = targetParameter && symbolOf(targetParameter.name);
              if ((same || literal) && baseSymbol) daemonBaseParameters.add(baseSymbol);
            });
          });
        }
      }
      ts.forEachChild(node, collectInjections);
    };
    collectInjections(file);
  }
  const referencesFetch = (node: ts.Node): boolean => {
    const symbol = symbolOf(node);
    if (symbol && (storedFetch.has(symbol) || homeFetchAliases.has(symbol))) return true;
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "homeFetch") return true;
    return ts.forEachChild(node, referencesFetch) ?? false;
  };
  let added = true;
  while (added) {
    added = false;
    for (const { target, value } of assignments) {
      if (!storedFetch.has(target) && checker.getSignaturesOfType(checker.getTypeAtLocation(value), ts.SignatureKind.Call).length > 0 && referencesFetch(value)) { storedFetch.add(target); added = true; }
    }
  }
  const edges: Map<ts.Node, Set<ts.Node>> = new Map();
  const reached: Set<ts.Node> = new Set();
  const calls: { node: ts.CallExpression; declaration: ts.SignatureDeclaration | ts.JSDocSignature; direct: boolean; source: string }[] = [];
  const references: { node: ts.Node; method: string; source: string }[] = [];
  const isRemoteReference = (node: ts.Node): boolean => checker.getSignaturesOfType(checker.getTypeAtLocation(node), ts.SignatureKind.Call)
    .some((signature) => {
      const declaration = signature.declaration;
      const source = declaration ? path.relative(root, declaration.getSourceFile().fileName).split(path.sep).join("/") : "";
      return isRemoteDaemonOp(source, declaration && ts.isFunctionDeclaration(declaration) ? declaration.name?.text : undefined);
    });
  const remoteNames = new Set(["runRemoteHttpOp"]);
  for (const file of scanFiles) {
    for (const statement of file.statements) {
      if (ts.isImportDeclaration(statement) && statement.importClause?.namedBindings && ts.isNamedImports(statement.importClause.namedBindings)) {
        for (const entry of statement.importClause.namedBindings.elements) {
          if ((entry.propertyName?.text ?? entry.name.text) === "runRemoteHttpOp") remoteNames.add(entry.name.text);
        }
      }
      const collectRemoteAliases = (node: ts.Node): void => {
        if (ts.isBindingElement(node) && (node.propertyName?.getText() ?? node.name.getText()) === "runRemoteHttpOp" && ts.isIdentifier(node.name)) remoteNames.add(node.name.text);
        ts.forEachChild(node, collectRemoteAliases);
      };
      collectRemoteAliases(statement);
    }
  }
  const addEdge = (from: ts.Node, to: ts.Node): void => {
    const targets = edges.get(from) ?? new Set<ts.Node>();
    targets.add(to);
    edges.set(from, targets);
  };
  for (const file of scanFiles) {
    const relative = path.relative(root, file.fileName).split(path.sep).join("/");
    const visit = (node: ts.Node, containing: ts.Node): void => {
      if (ts.isFunctionLike(node) && node !== containing) {
        addEdge(containing, node);
        containing = node;
      }
      if (ts.isCallExpression(node)) {
        const declaration = checker.getResolvedSignature(node)?.declaration;
        if (declaration) {
          const owner = declaration.parent;
          const source = path.relative(root, declaration.getSourceFile().fileName).split(path.sep).join("/");
          const method = getDeclName(declaration);
          const alias = ts.isIdentifier(node.expression) ? checker.getSymbolAtLocation(node.expression) : undefined;
          let structuralClient = false;
          let invoked: ts.Expression = node.expression;
          while (ts.isParenthesizedExpression(invoked) || ts.isAsExpression(invoked) || ts.isTypeAssertionExpression(invoked) ||
            ts.isNonNullExpression(invoked) || ts.isSatisfiesExpression(invoked)) invoked = invoked.expression;
          if (ts.isPropertyAccessExpression(invoked) && /^(get|getText|post|postText|postExpectText|put|delete|homeFetch)$/.test(invoked.name.text)) {
            const receiver = checker.getTypeAtLocation(invoked.expression);
            structuralClient = !(receiver.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) && checker.isTypeAssignableTo(daemonType, receiver);
          }
          const direct = (alias !== undefined && homeFetchAliases.has(alias)) ||
              structuralClient ||
              isDaemonMethod(source, ts.isClassDeclaration(owner) ? owner.name?.text : undefined, method) ||
              isRemoteDaemonOp(source, method);
          calls.push({ node, declaration, direct, source: relative });
          if (direct) reached.add(containing);
          else addEdge(containing, declaration);
        }
      }
      let expression = node;
      while ((ts.isParenthesizedExpression(expression.parent) || ts.isAsExpression(expression.parent) ||
        ts.isTypeAssertionExpression(expression.parent) || ts.isNonNullExpression(expression.parent) || ts.isSatisfiesExpression(expression.parent)) &&
        expression.parent.expression === expression) expression = expression.parent;
      const calledDirectly = ts.isCallExpression(expression.parent) && expression.parent.expression === expression;
      if (!calledDirectly && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) {
        const method = ts.isPropertyAccessExpression(node) ? node.name.text :
          ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression.text : undefined;
        if (method && checker.getSignaturesOfType(checker.getTypeAtLocation(node), ts.SignatureKind.Call).length > 0) {
          const receiver = checker.getTypeAtLocation(node.expression);
          let member = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(node) ? node.name : node.argumentExpression);
          if (member && (member.flags & ts.SymbolFlags.Alias)) member = checker.getAliasedSymbol(member);
          const declaration = member?.valueDeclaration;
          const owner = declaration?.parent;
          const source = declaration ? path.relative(root, declaration.getSourceFile().fileName).split(path.sep).join("/") : "";
          const knownDaemon = declaration && ts.isMethodDeclaration(declaration) && owner && ts.isClassDeclaration(owner) &&
            owner.name?.text === "DaemonClient" && (source === "packages/cli/src/client.ts" || source === "packages/tui/src/daemon-client.ts");
          const structural = /^(get|getText|post|postText|postExpectText|put|delete|homeFetch)$/.test(method) &&
            !(receiver.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) && checker.isTypeAssignableTo(daemonType, receiver);
          const remote = isRemoteReference(node);
          if (structural || knownDaemon || remote) {
            references.push({ node, method, source: relative });
            reached.add(containing);
          }
        }
      }
      if (!calledDirectly && ts.isIdentifier(node) && remoteNames.has(node.text) && !ts.isImportSpecifier(node.parent) && !ts.isBindingElement(node.parent) &&
          !ts.isExportSpecifier(node.parent) && !(ts.isFunctionDeclaration(node.parent) && node.parent.name === node) &&
          !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)) {
        if (isRemoteReference(node)) {
          references.push({ node, method: "runRemoteHttpOp", source: relative });
          reached.add(containing);
        }
      }
      ts.forEachChild(node, (child) => { visit(child, containing); });
    };
    ts.forEachChild(file, (child) => { visit(child, file); });
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (const [caller, callees] of edges) {
      if (!reached.has(caller) && [...callees].some((callee) => reached.has(callee))) {
        reached.add(caller);
        changed = true;
      }
    }
  }
  const baseFiles = new Set([...reached].map((node) => path.relative(root, node.getSourceFile().fileName).split(path.sep).join("/")));
  const baseSites: Map<string, number> = new Map();
  function recordSiteInto(targetSites: Map<string, number>, node: ts.Node, source: string, method: string): void {
    let enclosing: ts.Node | undefined = parentOf(node);
    let name = "<module>";
    while (enclosing) {
      if (ts.isFunctionLike(enclosing)) {
        const fnName = getDeclName(enclosing);
        if (fnName) {
          name = fnName;
          break;
        }
      }
      if ((ts.isArrowFunction(enclosing) || ts.isFunctionExpression(enclosing)) && ts.isVariableDeclaration(enclosing.parent)) {
        name = enclosing.parent.name.getText();
        break;
      }
      enclosing = parentOf(enclosing);
    }
    const key = `${source}:${name}:${method}`;
    targetSites.set(key, (targetSites.get(key) ?? 0) + 1);
  }
  for (const { node, declaration, direct, source } of calls) {
    if (!direct && !reached.has(declaration)) continue;
    let invoked: ts.Expression = node.expression;
    while (ts.isParenthesizedExpression(invoked) || ts.isAsExpression(invoked) || ts.isTypeAssertionExpression(invoked) ||
      ts.isNonNullExpression(invoked) || ts.isSatisfiesExpression(invoked)) invoked = invoked.expression;
    const method = getDeclName(declaration) ?? (ts.isPropertyAccessExpression(invoked) ? invoked.name.text : invoked.getText());
    recordSiteInto(baseSites, node, source, method);
  }
  // A reference cannot replace a call's count: that would hide the newly injected site.
  for (const { node, method, source } of references) recordSiteInto(baseSites, node, source, `${method}#reference`);
  // Origin-provenance rule (workspaces-cw6k): relative /api paths, configured OpenRig daemon-host
  // producers, and unallowlisted literal absolute /api URLs all fail closed; only canonical origins
  // listed in KNOWN_NON_DAEMON_API_ORIGINS (or non-/api routes and opaque non-daemon params) are excluded.
  const daemonWrappers: Set<ts.Node> = new Set();
  const isClient = (node: ts.Node): boolean => {
    for (let current: ts.Node | undefined = node; current; current = parentOf(current)) {
      if (ts.isClassDeclaration(current)) {
        const source = path.relative(root, current.getSourceFile().fileName).split(path.sep).join("/");
        return current.name?.text === "DaemonClient" && /packages\/(cli\/src\/client|tui\/src\/daemon-client)\.ts$/.test(source);
      }
    }
    return false;
  };
  for (const { node, declaration } of calls) {
    if (node.arguments.some(referencesFetch) && (isClient(node) ||
        (ts.isCallExpression(node.parent) && node.parent.expression === node && node.parent.arguments.some((arg) => arg.getText().includes("/api/"))))) daemonWrappers.add(declaration);
  }
  const inDaemonWrapper = (node: ts.Node): boolean => {
    for (let current: ts.Node | undefined = parentOf(node); current; current = parentOf(current)) {
      if (daemonWrappers.has(current)) return true;
      if (ts.isVariableDeclaration(current) && current.initializer && ts.isArrowFunction(current.initializer) &&
          current.type && hasFetchType(current.type)) {
        const symbol = symbolOf(current.name);
        // A callback installed as a daemon client's fetch is invoked by that client.
        const file = current.getSourceFile();
        const installState = { installed: false };
        const findInstall = (n: ts.Node): void => {
          if (ts.isNewExpression(n) && n.expression.getText() === "DaemonClient" &&
              n.arguments?.some((arg) => {
                let found = false;
                const find = (child: ts.Node): void => { if (symbolOf(child) === symbol) found = true; ts.forEachChild(child, find); };
                find(arg); return found;
              })) installState.installed = true;
          ts.forEachChild(n, findInstall);
        };
        findInstall(file);
        if (installState.installed) return true;
      }
    }
    return false;
  };
  const isStoredCallee = (expression: ts.Expression): boolean => {
    if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isNonNullExpression(expression)) return isStoredCallee(expression.expression);
    if (ts.isBinaryExpression(expression) && expression.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) return isStoredCallee(expression.left) || isStoredCallee(expression.right);
    const symbol = symbolOf(expression);
    if (symbol && (storedFetch.has(symbol) || homeFetchAliases.has(symbol))) return true;
    return ts.isCallExpression(expression) && referencesFetch(expression) && checker.getSignaturesOfType(checker.getTypeAtLocation(expression), ts.SignatureKind.Call).length > 0;
  };
  const relPath = (n: ts.Node): string => path.relative(root, n.getSourceFile().fileName).split(path.sep).join("/");
  const unwrapExpr = (expr: ts.Expression): ts.Expression => {
    let cur = expr;
    while (
      ts.isParenthesizedExpression(cur) ||
      ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isNonNullExpression(cur) ||
      ts.isSatisfiesExpression(cur)
    ) cur = cur.expression;
    return cur;
  };
  const resolveSymbol = (node: ts.Node): ts.Symbol | undefined => {
    let sym = symbolOf(node);
    if (sym && (sym.flags & ts.SymbolFlags.Alias)) sym = checker.getAliasedSymbol(sym);
    return sym;
  };
  const isConstVariableDeclaration = (decl: ts.Declaration | undefined): decl is ts.VariableDeclaration & { initializer: ts.Expression } => {
    if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer) return false;
    return ts.isVariableDeclarationList(decl.parent) && Boolean(decl.parent.flags & ts.NodeFlags.Const);
  };
  const isNewUrlExpr = (expr: ts.Expression): expr is ts.NewExpression =>
    ts.isNewExpression(expr) && unwrapExpr(expr.expression).getText() === "URL";
  const isNewRequestExpr = (expr: ts.Expression): expr is ts.NewExpression =>
    ts.isNewExpression(expr) && unwrapExpr(expr.expression).getText() === "Request";
  const unwrapFetchInput = (expr: ts.Expression, visited = new Set<ts.Node>()): ts.Expression => {
    const cur = unwrapExpr(expr);
    if (visited.has(cur)) return cur;
    visited.add(cur);
    if (isNewRequestExpr(cur) && cur.arguments?.[0]) {
      return unwrapFetchInput(cur.arguments[0], visited);
    }
    if (ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression) && cur.expression.name.text === "toString" && cur.arguments.length === 0) {
      const target = unwrapExpr(cur.expression.expression);
      if (isNewUrlExpr(target)) return target;
      if (ts.isIdentifier(target)) {
        const decl = resolveSymbol(target)?.valueDeclaration;
        if (isConstVariableDeclaration(decl) && isNewUrlExpr(unwrapExpr(decl.initializer))) return unwrapExpr(decl.initializer);
      }
    }
    if (ts.isPropertyAccessExpression(cur) && cur.name.text === "href") {
      const target = unwrapExpr(cur.expression);
      if (isNewUrlExpr(target)) return target;
      if (ts.isIdentifier(target)) {
        const decl = resolveSymbol(target)?.valueDeclaration;
        if (isConstVariableDeclaration(decl) && isNewUrlExpr(unwrapExpr(decl.initializer))) return unwrapExpr(decl.initializer);
      }
    }
    return cur;
  };
  const isApiPath = (pathname: string): boolean => pathname === "/api" || pathname.startsWith("/api/");
  const isRelativeApiPrefix = (text: string): boolean => /^\/api(?:$|\/|\?|#)/.test(text);
  const containsApiSegment = (text: string): boolean => /(?:^|\/)api(?:$|\/|\?|#)/.test(text);
  const hasSchemeOrProtocolRelative = (text: string): boolean => /^[a-z][a-z0-9+.-]*:\/\//i.test(text) || text.startsWith("//");
  const isApiSuffix = (suffix: string): boolean => {
    if (isRelativeApiPrefix(suffix)) return true;
    if (!suffix.startsWith("/")) return false;
    try {
      return isApiPath(new URL(suffix, "http://placeholder.invalid").pathname);
    } catch {
      return containsApiSegment(suffix);
    }
  };
  const flattenPlus = (expr: ts.Expression): ts.Expression[] => {
    const cur = unwrapExpr(expr);
    if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      return [...flattenPlus(cur.left), ...flattenPlus(cur.right)];
    }
    return [cur];
  };
  const resolveStaticString = (expr: ts.Expression, visited = new Set<ts.Node>()): string | null => {
    const cur = unwrapFetchInput(expr);
    if (visited.has(cur)) return null;
    const nextVisited = new Set(visited);
    nextVisited.add(cur);
    if (ts.isStringLiteralLike(cur)) return cur.text;
    if (ts.isIdentifier(cur)) {
      const decl = resolveSymbol(cur)?.valueDeclaration;
      if (isConstVariableDeclaration(decl)) return resolveStaticString(decl.initializer, nextVisited);
      return null;
    }
    if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const left = resolveStaticString(cur.left, nextVisited);
      const right = resolveStaticString(cur.right, nextVisited);
      return left !== null && right !== null ? left + right : null;
    }
    if (ts.isTemplateExpression(cur)) {
      let out = cur.head.text;
      for (const span of cur.templateSpans) {
        const val = resolveStaticString(span.expression, nextVisited);
        if (val === null) return null;
        out += val + span.literal.text;
      }
      return out;
    }
    if (isNewUrlExpr(cur) && cur.arguments && cur.arguments.length >= 1) {
      const [arg0, arg1] = cur.arguments;
      if (!arg0) return null;
      const first = resolveStaticString(arg0, nextVisited);
      if (first === null) return null;
      if (!arg1) {
        try { return new URL(first).href; } catch { return first; }
      }
      const second = resolveStaticString(arg1, nextVisited);
      if (second === null) return null;
      try { return new URL(first, second).href; } catch { return hasSchemeOrProtocolRelative(first) ? first : `${second}${first}`; }
    }
    return null;
  };
  const materializeSyntheticString = (expr: ts.Expression, visited = new Set<ts.Node>()): string | null => {
    const cur = unwrapFetchInput(expr);
    if (visited.has(cur)) return null;
    const nextVisited = new Set(visited);
    nextVisited.add(cur);
    if (ts.isStringLiteralLike(cur)) return cur.text;
    if (ts.isIdentifier(cur)) {
      const decl = resolveSymbol(cur)?.valueDeclaration;
      if (isConstVariableDeclaration(decl)) return materializeSyntheticString(decl.initializer, nextVisited);
      return null;
    }
    if (ts.isTemplateExpression(cur)) {
      return cur.head.text + cur.templateSpans.map((s) => (materializeSyntheticString(s.expression, nextVisited) ?? "__dyn__") + s.literal.text).join("");
    }
    if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const parts = flattenPlus(cur).map((p) => materializeSyntheticString(p, nextVisited));
      if (parts.every((p) => p === null)) return null;
      return parts.map((p) => p ?? "__dyn__").join("");
    }
    return null;
  };
  const isMutableUrlVariable = (expr: ts.Expression): string | null => {
    const cur = unwrapExpr(expr);
    if (!ts.isIdentifier(cur)) return null;
    const decl = resolveSymbol(cur)?.valueDeclaration;
    if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer) return null;
    if (isConstVariableDeclaration(decl)) return null;
    const initVal = resolveStaticString(decl.initializer);
    return initVal !== null && hasSchemeOrProtocolRelative(initVal) ? initVal : null;
  };
  const callSiteArgsOf = (param: ts.ParameterDeclaration, contextFile: ts.SourceFile): ts.Expression[] => {
    if (!ts.isFunctionLike(param.parent)) return [];
    const owner = param.parent;
    const index = owner.parameters.indexOf(param);
    if (index < 0) return [];
    const found: ts.Expression[] = [];
    for (const { node: call, declaration: target } of calls) {
      const arg = call.arguments[index];
      if (target === owner && arg !== undefined &&
          (call.getSourceFile() === owner.getSourceFile() || contextFile === owner.getSourceFile())) {
        found.push(arg);
      }
    }
    return found;
  };
  const isDaemonClientType = (type: ts.Type): boolean => {
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
    return checker.isTypeAssignableTo(daemonType, type) || (tuiDaemonType !== undefined && checker.isTypeAssignableTo(tuiDaemonType, type));
  };
  const isHttpHostEntryType = (type: ts.Type): boolean => {
    if (!httpHostEntryType || (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown))) return false;
    const parts = type.isUnion() ? type.types : [type];
    return parts.some((part) => {
      if (part.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Undefined | ts.TypeFlags.Null)) return false;
      return (httpHostEntrySymbol !== undefined && part.getSymbol() === httpHostEntrySymbol) ||
        checker.isTypeAssignableTo(part, httpHostEntryType);
    });
  };
  const producerOf = (expr: ts.Expression, visited = new Set<ts.Node>()): { source: string; name: string } | null => {
    const cur = unwrapExpr(expr);
    if (visited.has(cur)) return null;
    const nextVisited = new Set(visited);
    nextVisited.add(cur);
    if (ts.isCallExpression(cur)) {
      const decl = checker.getResolvedSignature(cur)?.declaration;
      if (decl && ts.isFunctionDeclaration(decl) && decl.name) {
        return { source: relPath(decl), name: decl.name.text };
      }
      return null;
    }
    if (ts.isIdentifier(cur)) {
      const decl = resolveSymbol(cur)?.valueDeclaration;
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
        return producerOf(decl.initializer, nextVisited);
      }
      return null;
    }
    if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur)) {
      return producerOf(cur.expression, nextVisited);
    }
    return null;
  };
  const isProcessEnvDaemonUrl = (expr: ts.Expression): boolean => {
    const cur = unwrapExpr(expr);
    const isEnvObj = (node: ts.Expression): boolean => {
      const u = unwrapExpr(node);
      if (ts.isPropertyAccessExpression(u) && u.name.text === "env" && ts.isIdentifier(u.expression) && u.expression.text === "process") return true;
      if (ts.isIdentifier(u)) {
        const decl = resolveSymbol(u)?.valueDeclaration;
        if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
          const init = unwrapExpr(decl.initializer);
          if (ts.isBinaryExpression(init) && (init.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || init.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
            return isEnvObj(init.left) || isEnvObj(init.right);
          }
          return isEnvObj(init);
        }
      }
      return false;
    };
    if (ts.isPropertyAccessExpression(cur) && (cur.name.text === "OPENRIG_URL" || cur.name.text === "RIGGED_URL")) {
      return isEnvObj(cur.expression);
    }
    if (ts.isElementAccessExpression(cur) && ts.isStringLiteralLike(cur.argumentExpression) &&
        (cur.argumentExpression.text === "OPENRIG_URL" || cur.argumentExpression.text === "RIGGED_URL")) {
      return isEnvObj(cur.expression);
    }
    return false;
  };
  const daemonBase = (value: ts.Node, contextFile: ts.SourceFile, visited = new Set<ts.Node>()): boolean => {
    const cur = ts.isExpression(value) ? unwrapExpr(value) : value;
    if (visited.has(cur)) return false;
    const nextVisited = new Set(visited);
    nextVisited.add(cur);
    if (ts.isExpression(cur) && isProcessEnvDaemonUrl(cur)) return true;
    if (ts.isBinaryExpression(cur) && (cur.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || cur.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
      return daemonBase(cur.left, contextFile, nextVisited) || daemonBase(cur.right, contextFile, nextVisited);
    }
    if (ts.isConditionalExpression(cur)) {
      return daemonBase(cur.whenTrue, contextFile, nextVisited) || daemonBase(cur.whenFalse, contextFile, nextVisited);
    }
    if (ts.isTemplateExpression(cur)) {
      return cur.templateSpans.some((span) => daemonBase(span.expression, contextFile, nextVisited));
    }
    if (ts.isIdentifier(cur)) {
      const sym = symbolOf(cur);
      if (sym && daemonBaseParameters.has(sym)) return true;
      const decl = resolveSymbol(cur)?.valueDeclaration;
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
        return daemonBase(decl.initializer, contextFile, nextVisited);
      }
      if (decl && ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent) && ts.isVariableDeclaration(decl.parent.parent) && decl.parent.parent.initializer) {
        const propName = decl.propertyName?.getText() ?? decl.name.getText();
        const prod = producerOf(decl.parent.parent.initializer);
        if (prod && (
          (prod.source === "packages/cli/src/home-daemon-address.ts" && prod.name === "resolveHomeDaemon" && (propName === "url" || propName === "host" || propName === "port")) ||
          (prod.source === "packages/cli/src/own-daemon-endpoint.ts" && prod.name === "ownDaemonEndpoint" && propName === "url") ||
          (prod.source === "packages/cli/src/client.ts" && prod.name === "resolveExplicitDaemonUrl" && propName === "url") ||
          (prod.source === "packages/cli/src/commands/startup-proof.ts" && prod.name === "resolveStartupProofEndpoint" && propName === "baseUrl")
        )) return true;
      }
      if (decl && ts.isParameter(decl)) {
        return callSiteArgsOf(decl, contextFile).some((arg) => daemonBase(arg, contextFile, nextVisited));
      }
      return false;
    }
    if (ts.isPropertyAccessExpression(cur)) {
      const prop = cur.name.text;
      if (prop === "baseUrl" && isDaemonClientType(checker.getTypeAtLocation(cur.expression))) return true;
      if (prop === "url" && isHttpHostEntryType(checker.getTypeAtLocation(cur.expression))) return true;
      const prod = producerOf(cur.expression);
      if (prod) {
        if (prod.source === "packages/cli/src/home-daemon-address.ts" && prod.name === "resolveHomeDaemon" && (prop === "url" || prop === "host" || prop === "port")) return true;
        if (prod.source === "packages/cli/src/own-daemon-endpoint.ts" && prod.name === "ownDaemonEndpoint" && prop === "url") return true;
        if (prod.source === "packages/cli/src/client.ts" && prod.name === "resolveExplicitDaemonUrl" && prop === "url") return true;
        if (prod.source === "packages/cli/src/commands/startup-proof.ts" && prod.name === "resolveStartupProofEndpoint" && prop === "baseUrl") return true;
        if (prod.source === "packages/cli/src/host-registry.ts" && (prod.name === "loadHostRegistry" || prod.name === "validateHostRegistry" || prod.name === "resolveHost") && prop === "url") return true;
      }
      return false;
    }
    if (ts.isCallExpression(cur)) {
      if (ts.isPropertyAccessExpression(cur.expression) && /^(replace|trim|trimEnd|trimStart)$/.test(cur.expression.name.text)) {
        return daemonBase(cur.expression.expression, contextFile, nextVisited);
      }
      const decl = checker.getResolvedSignature(cur)?.declaration;
      if (decl && ts.isFunctionDeclaration(decl) && decl.name) {
        const src = relPath(decl);
        const fn = decl.name.text;
        if (src === "packages/cli/src/daemon-lifecycle.ts" && fn === "getDaemonUrl") return true;
        if (src === "packages/tui/src/daemon-client.ts" && fn === "defaultDaemonUrl") return true;
        if (src === "packages/cli/src/client.ts" && (fn === "localDaemonUrl" || fn === "homeDaemonClientUrl")) return true;
        if (src === "packages/cli/src/openrig-compat.ts" && fn === "readOpenRigEnv") {
          return cur.arguments.some((arg) => {
            const key = resolveStaticString(arg);
            return key === "OPENRIG_URL" || key === "RIGGED_URL";
          });
        }
      }
      return false;
    }
    return false;
  };
  const storedCandidates = calls.filter(({ node, direct }) => {
    if (direct || !isStoredCallee(node.expression)) return false;
    // An immediately returned homeFetch was already inventoried as a method
    // call; it is not a callback stored for a later invocation.
    if (ts.isCallExpression(node.expression) && ts.isPropertyAccessExpression(node.expression.expression) &&
        node.expression.expression.name.text === "homeFetch") return false;
    return true;
  });
  type ArgVerdict = "counted" | "excluded-allowlisted" | "excluded-non-api" | "excluded-opaque" | "forwarded";
  return (knownNonDaemonOrigins: ReadonlySet<string>): DaemonCallsResult => {
    const files = new Set(baseFiles);
    const sites = new Map(baseSites);
    const matchedNonDaemonOrigins: Set<string> = new Set();
    const classifyStaticUrl = (raw: string): "counted" | "excluded-allowlisted" | "excluded-non-api" => {
    if (isRelativeApiPrefix(raw)) return "counted";
    if (raw.startsWith("/") && !raw.startsWith("//")) return "excluded-non-api";
    if (raw.startsWith("//")) return containsApiSegment(raw) ? "counted" : "excluded-non-api";
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
      try {
        const parsed = new URL(raw);
        if (!isApiPath(parsed.pathname)) return "excluded-non-api";
        if (knownNonDaemonOrigins.has(parsed.origin)) {
          matchedNonDaemonOrigins.add(parsed.origin);
          return "excluded-allowlisted";
        }
        return "counted";
      } catch {
        return containsApiSegment(raw) ? "counted" : "excluded-non-api";
      }
    }
    return "excluded-non-api";
  };
  const classifyDynamicBase = (baseExpr: ts.Expression, apiPath: string, contextFile: ts.SourceFile, visited: Set<ts.Node>): ArgVerdict => {
    if (!isApiSuffix(apiPath)) return "excluded-non-api";
    const cur = unwrapExpr(baseExpr);
    if (visited.has(cur)) return "excluded-opaque";
    const nextVisited = new Set(visited);
    nextVisited.add(cur);
    const staticBase = resolveStaticString(cur);
    if (staticBase !== null) {
      if (hasSchemeOrProtocolRelative(staticBase)) {
        try {
          return classifyStaticUrl(new URL(apiPath, staticBase).href);
        } catch {
          return classifyStaticUrl(`${staticBase}${apiPath}`);
        }
      }
      return classifyStaticUrl(`${staticBase}${apiPath}`);
    }
    if (isMutableUrlVariable(cur) !== null) return "counted";
    if (ts.isIdentifier(cur)) {
      const sym = symbolOf(cur);
      if (sym && daemonBaseParameters.has(sym)) return "counted";
      const decl = resolveSymbol(cur)?.valueDeclaration;
      if (decl && ts.isParameter(decl)) {
        const argList = callSiteArgsOf(decl, contextFile);
        if (argList.length > 0) {
          let sawAllowlisted = false;
          for (const arg of argList) {
            const v = classifyDynamicBase(arg, apiPath, contextFile, nextVisited);
            if (v === "counted") return "counted";
            if (v === "excluded-allowlisted") sawAllowlisted = true;
          }
          return sawAllowlisted ? "excluded-allowlisted" : "excluded-opaque";
        }
      }
    }
    if (daemonBase(cur, contextFile)) return "counted";
    return "excluded-opaque";
  };
  const classifyArg = (expr: ts.Expression, contextFile: ts.SourceFile, visited = new Set<ts.Node>()): ArgVerdict => {
    const cur = unwrapFetchInput(expr);
    if (visited.has(cur)) return "forwarded";
    const nextVisited = new Set(visited);
    nextVisited.add(cur);
    const staticFull = resolveStaticString(cur);
    if (staticFull !== null) return classifyStaticUrl(staticFull);
    if (isNewUrlExpr(cur) && cur.arguments && cur.arguments.length >= 1) {
      const [arg0, arg1] = cur.arguments;
      if (!arg0) return "forwarded";
      if (!arg1) return classifyArg(arg0, contextFile, nextVisited);
      const firstStatic = resolveStaticString(arg0);
      if (firstStatic !== null) {
        if (hasSchemeOrProtocolRelative(firstStatic)) return classifyStaticUrl(firstStatic);
        const normalizedPath = firstStatic.startsWith("/") ? firstStatic : `/${firstStatic}`;
        return classifyDynamicBase(arg1, normalizedPath, contextFile, nextVisited);
      }
      const firstSynthetic = materializeSyntheticString(arg0, nextVisited);
      if (firstSynthetic !== null && !firstSynthetic.startsWith("__dyn__")) {
        if (hasSchemeOrProtocolRelative(firstSynthetic)) return classifyStaticUrl(firstSynthetic);
        const normalizedPath = firstSynthetic.startsWith("/") ? firstSynthetic : `/${firstSynthetic}`;
        return classifyDynamicBase(arg1, normalizedPath, contextFile, nextVisited);
      }
      const firstVerdict = classifyArg(arg0, contextFile, nextVisited);
      if (firstVerdict === "counted") return "counted";
      const baseVerdict = classifyDynamicBase(arg1, "/api/__dyn__", contextFile, nextVisited);
      if (baseVerdict === "counted" || baseVerdict === "excluded-allowlisted") return baseVerdict;
      return "forwarded";
    }
    if (ts.isTemplateExpression(cur)) {
      if (cur.head.text !== "") {
        if (isRelativeApiPrefix(cur.head.text)) return "counted";
        const rest = cur.templateSpans.map((s) => (materializeSyntheticString(s.expression, nextVisited) ?? "__dyn__") + s.literal.text).join("");
        if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]+(?:\/|$)/i.test(cur.head.text) &&
            (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]+\//i.test(cur.head.text) || rest.startsWith("/"))) {
          return classifyStaticUrl(cur.head.text + rest);
        }
        if (hasSchemeOrProtocolRelative(cur.head.text)) {
          return containsApiSegment(cur.head.text + rest) ? "counted" : "excluded-non-api";
        }
        return "excluded-non-api";
      }
      const firstSpan = cur.templateSpans[0];
      if (!firstSpan) return "excluded-non-api";
      const suffix = firstSpan.literal.text + cur.templateSpans.slice(1).map((s) => (materializeSyntheticString(s.expression, nextVisited) ?? "__dyn__") + s.literal.text).join("");
      if (suffix === "" && cur.templateSpans.length === 1) return classifyArg(firstSpan.expression, contextFile, nextVisited);
      if (isApiSuffix(suffix)) return classifyDynamicBase(firstSpan.expression, suffix, contextFile, nextVisited);
      return "excluded-non-api";
    }
    if (ts.isBinaryExpression(cur) && cur.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const parts = flattenPlus(cur);
      const firstPart = parts[0];
      if (!firstPart) return "excluded-non-api";
      const firstStatic = resolveStaticString(firstPart);
      const suffix = parts.slice(1).map((p) => materializeSyntheticString(p, nextVisited) ?? "__dyn__").join("");
      if (firstStatic !== null) {
        if (isRelativeApiPrefix(firstStatic)) return "counted";
        if (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]+(?:\/|$)/i.test(firstStatic) &&
            (/^[a-z][a-z0-9+.-]*:\/\/[^/?#]+\//i.test(firstStatic) || suffix.startsWith("/"))) {
          return classifyStaticUrl(firstStatic + suffix);
        }
        if (hasSchemeOrProtocolRelative(firstStatic)) {
          return containsApiSegment(firstStatic + suffix) ? "counted" : "excluded-non-api";
        }
        return "excluded-non-api";
      }
      if (isApiSuffix(suffix)) return classifyDynamicBase(firstPart, suffix, contextFile, nextVisited);
      const firstSynthetic = materializeSyntheticString(firstPart, nextVisited);
      if (firstSynthetic !== null && !firstSynthetic.startsWith("__dyn__")) {
        const combined = firstSynthetic + suffix;
        if (isRelativeApiPrefix(combined)) return "counted";
        if (hasSchemeOrProtocolRelative(firstSynthetic)) {
          const schemeEnd = firstSynthetic.indexOf("://");
          const slashAfterHost = schemeEnd >= 0 ? firstSynthetic.indexOf("/", schemeEnd + 3) : -1;
          if (slashAfterHost >= 0 && !firstSynthetic.slice(0, slashAfterHost).includes("__dyn__")) {
            return classifyStaticUrl(combined);
          }
          return containsApiSegment(combined) ? "counted" : "excluded-non-api";
        }
      }
      return "excluded-non-api";
    }
    if (ts.isIdentifier(cur)) {
      const mutableInit = isMutableUrlVariable(cur);
      if (mutableInit !== null) {
        const v = classifyStaticUrl(mutableInit);
        return v === "excluded-non-api" ? "excluded-non-api" : "counted";
      }
      const decl = resolveSymbol(cur)?.valueDeclaration;
      if (decl && ts.isVariableDeclaration(decl) && decl.initializer) {
        const v = classifyArg(decl.initializer, contextFile, nextVisited);
        return !isConstVariableDeclaration(decl) && v === "excluded-allowlisted" ? "counted" : v;
      }
      if (decl && ts.isParameter(decl)) {
        const argList = callSiteArgsOf(decl, contextFile);
        if (argList.length > 0) {
          let sawAllowlisted = false;
          let sawNonApi = false;
          for (const arg of argList) {
            const v = classifyArg(arg, contextFile, nextVisited);
            if (v === "counted") return "counted";
            if (v === "excluded-allowlisted") sawAllowlisted = true;
            else if (v === "excluded-non-api") sawNonApi = true;
          }
          if (sawAllowlisted) return "excluded-allowlisted";
          if (sawNonApi) return "excluded-non-api";
        }
      }
    }
    return "forwarded";
  };
  for (const { node, source } of storedCandidates) {
    const argument = node.arguments[0];
    const healthRoute = argument?.getText().includes('/healthz');
    if (isClient(node)) {
      if (!healthRoute) {
        recordSiteInto(sites, node, source, "fetch#stored");
        files.add(source);
      }
      continue;
    }
    const verdict = argument ? classifyArg(argument, node.getSourceFile()) : "forwarded";
    if (verdict === "counted" || (verdict === "forwarded" && !healthRoute && inDaemonWrapper(node))) {
      recordSiteInto(sites, node, source, "fetch#stored");
      files.add(source);
    }
  }
  return { files, sites, matchedNonDaemonOrigins };
  };
}

vi.mock("../src/daemon-lifecycle.js", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("../src/daemon-lifecycle.js");
  return { ...actual, getDaemonStatus: vi.fn(() => Promise.resolve({ state: "running", healthy: true, pid: 1, port: 7433 })), getDaemonUrl: vi.fn(() => "http://fixture") };
});

it("counts an injected callback with a named fetch type", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const file = "packages/cli/test/fixtures/refusal-hint-stored-fetch.ts";
  const text = fs.readFileSync(path.join(root, file), "utf8") + `\ntype ReviewFetch = typeof fetch; export function reviewAlias(injected: ReviewFetch) { const saved = injected; return saved("/api/alias-probe"); }\ntype Unrelated = (value: string) => string; export function reviewUnrelated(injected: Unrelated) { const saved = injected; return saved("/api/not-a-fetch"); }\n`;
  const sites = daemonCalls(root, file, { file, text }).sites;
  expect(sites.get(`${file}:reviewAlias:fetch#stored`) ?? 0).toBe(1);
  expect(sites.get(`${file}:reviewUnrelated:fetch#stored`) ?? 0).toBe(0);
});

it("excludes an allowlisted external base concatenated with an API path and fails closed when unallowlisted", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const file = "packages/cli/test/fixtures/refusal-hint-stored-fetch.ts";
  const text = fs.readFileSync(path.join(root, file), "utf8") + `\nexport function reviewExternalConcat(injected: typeof fetch) { const saved = injected; const endpoint = "https://example.invalid"; return saved(endpoint + "/api/external"); }\nexport function reviewRelative(injected: typeof fetch) { const saved = injected; return saved("/api/internal"); }\n`;
  const allowlisted = daemonCalls(root, file, { file, text }, { knownNonDaemonOrigins: new Set(["https://example.invalid"]) }).sites;
  expect(allowlisted.get(`${file}:reviewExternalConcat:fetch#stored`) ?? 0).toBe(0);
  expect(allowlisted.get(`${file}:reviewRelative:fetch#stored`) ?? 0).toBe(1);
  const unallowlisted = daemonCalls(root, file, { file, text }).sites;
  expect(unallowlisted.get(`${file}:reviewExternalConcat:fetch#stored`) ?? 0).toBe(1);
  expect(unallowlisted.get(`${file}:reviewRelative:fetch#stored`) ?? 0).toBe(1);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); process.exitCode = undefined; });

// workspaces-06u5: the daemon holds no token; its refusal is the peer-trust gate's, for a request from outside the tailnet.
const OUTSIDE = { incoming: { socket: { remoteAddress: "192.168.1.20", localAddress: "100.64.7.8" } }, outgoing: {} };

/** Every route sits behind the daemon's terminal auth middleware; `seen` records each request's path and status. */
function daemon() {
  const app = new Hono();
  app.use("*", peerTrustGateMiddleware());
  app.all("*", (c) => c.json({ ok: true }));
  const seen: { path: string; status: number }[] = [];
  const href = (url: string | URL | Request): string => (typeof url === "string" ? url : url instanceof URL ? url.href : url.url);
  const client = new DaemonClient("http://fixture", { fetchImpl: async (url, init) => {
    const response = await app.request(new Request(href(url), init), undefined, OUTSIDE);
    seen.push({ path: new URL(href(url)).pathname, status: response.status });
    return response;
  } });
  const deps: StatusDeps = { lifecycleDeps: {} as StatusDeps["lifecycleDeps"], clientFactory: () => client };
  return { app, seen, deps };
}

/** The hint line the peer-trust gate's own 403 body produces, read from the producer rather than copied into the test. The request
 *  carries no Authorization header, as no CLI request does since workspaces-06u5. */
let HINT = "";
let BODY: Record<string, unknown> = {};
beforeAll(async () => {
  const response = await daemon().app.request(new Request("http://fixture/api/transport/send", { method: "POST" }), undefined, OUTSIDE);
  BODY = await response.json() as Record<string, unknown>;
  expect(response.status).toBe(403);
  expect(typeof BODY["what_to_do"]).toBe("string");
  HINT = `what to do: ${String(BODY["what_to_do"]).trim()}`;
});

async function run(parse: () => Promise<unknown>): Promise<{ stderr: string[]; stdout: string[]; exitCode: typeof process.exitCode }> {
  const stderr: string[] = []; const stdout: string[] = [];
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => { stderr.push(a.map(String).join(" ")); });
  vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => { stdout.push(a.map(String).join(" ")); });
  await parse();
  return { stderr, stdout, exitCode: process.exitCode };
}

/** The hint is printed exactly once per refusal line, directly under the line that starts with `first`. */
function expectHintUnder(stderr: string[], first: string | RegExp, times = 1): void {
  const starts = (line: string) => typeof first === "string" ? line.startsWith(first) : first.test(line);
  const at = stderr.map((line, i) => (starts(line) ? i : -1)).filter((i) => i >= 0);
  expect(at, `no stderr line starts with ${String(first)}; stderr: ${JSON.stringify(stderr)}`).toHaveLength(times);
  for (const i of at) expect(stderr[i + 1]).toBe(HINT);
  expect(stderr.filter((line) => line === HINT)).toHaveLength(times);
}

describe("workspaces-cmkn: a refused terminal-class verb prints the daemon's what_to_do under its own line", () => {
  it("rig send (one seat): 'outside_tailnet', then the hint", async () => {
    const d = daemon();
    const out = await run(() => sendCommand(d.deps).parseAsync(["node", "send", "dev@my-rig", "hello"]));
    expect(d.seen.map((s) => s.status)).toContain(403);
    expectHintUnder(out.stderr, "outside_tailnet");
    expect(out.exitCode).toBe(1);
  });

  it("rig send --rig (fan-out): 'outside_tailnet', then the hint", async () => {
    const d = daemon();
    const out = await run(() => sendCommand(d.deps).parseAsync(["node", "send", "--rig", "my-rig", "hello"]));
    expect(d.seen.map((s) => s.status)).toContain(403);
    expectHintUnder(out.stderr, "outside_tailnet");
    expect(out.exitCode).toBe(1);
  });

  it("rig send --host <http host>: this host's daemon refuses the held send; 'outside_tailnet', then the hint", async () => {
    const d = daemon();
    const deps: SendDeps = { ...d.deps, hostRegistryLoader: () => ({ ok: true as const, registry: { hosts: [{ id: "sparky", transport: "http" as const, url: "http://sparky:7433" }] } }) };
    const out = await run(() => sendCommand(deps).parseAsync(["node", "send", "dev@rig", "hello", "--host", "sparky"]));
    expect(d.seen).toContainEqual({ path: "/api/messages/send-far", status: 403 });
    expectHintUnder(out.stderr, "outside_tailnet");
    expect(out.exitCode).toBe(1);
  });

  it("rig send --json follows the ob79 refusal document contract: ok: false + daemon body on stdout, and one hint line on stderr", async () => {
    const d = daemon();
    const out = await run(() => sendCommand(d.deps).parseAsync(["node", "send", "dev@my-rig", "hello", "--json"]));
    expect(out.stdout.map((line) => JSON.parse(line) as unknown)).toEqual([{ ...BODY, ok: false }]);
    const todo = typeof BODY["what_to_do"] === "string" ? BODY["what_to_do"] : "";
    expect(out.stderr.filter((line) => line.startsWith("what to do:"))).toEqual([`what to do: ${todo}`]);
    expect(out.exitCode).toBe(1);
  });

  it("rig capture: 'outside_tailnet', then the hint", async () => {
    const d = daemon();
    const out = await run(() => captureCommand(d.deps).parseAsync(["node", "capture", "dev@my-rig"]));
    expect(d.seen).toContainEqual({ path: "/api/transport/capture", status: 403 });
    expectHintUnder(out.stderr, "outside_tailnet");
    expect(out.exitCode).toBe(1);
  });

  it("rig compact: 'outside_tailnet', then the hint", async () => {
    const d = daemon();
    const out = await run(() => compactCommand(d.deps).parseAsync(["node", "compact", "dev@my-rig"]));
    expect(d.seen).toContainEqual({ path: "/api/compaction/trigger", status: 403 });
    expectHintUnder(out.stderr, "outside_tailnet");
    expect(out.exitCode).toBe(1);
  });

  it("rig ask: its own 'Failed to query rig' line, then the hint", async () => {
    const d = daemon();
    const out = await run(() => askCommand(d.deps).parseAsync(["node", "ask", "my-rig", "what changed"]));
    expect(d.seen).toContainEqual({ path: "/api/ask", status: 403 });
    expectHintUnder(out.stderr, "Failed to query rig (HTTP 403)");
    expect(out.exitCode).toBe(2);
  });

  it("rig reconcile-session: the body's message, then the hint", async () => {
    const d = daemon();
    const out = await run(() => reconcileSessionCommand(d.deps).parseAsync(["node", "reconcile-session", "dev@my-rig"]));
    expect(d.seen).toContainEqual({ path: "/api/sessions/dev%40my-rig/reconcile", status: 403 });
    expectHintUnder(out.stderr, must(String(BODY["message"]).split(":")[0], "refusal message prefix"));
    expect(out.exitCode).toBe(1);
  });

  it("rig seat clear-attention: 'error: outside_tailnet', then the hint", async () => {
    const d = daemon();
    const out = await run(() => seatCommand(d.deps).parseAsync(["node", "seat", "clear-attention", "dev@my-rig"]));
    expect(d.seen).toContainEqual({ path: "/api/sessions/dev%40my-rig/clear-attention", status: 403 });
    expectHintUnder(out.stderr, "error: outside_tailnet");
    expect(out.exitCode).toBe(1);
  });



  it("rig seat set-resume-token: the body's message, then the hint", async () => {
    const d = daemon();
    const out = await run(() => seatCommand({ ...d.deps, readStdin: () => Promise.resolve("synthetic-resume") }).parseAsync(["node", "seat", "set-resume-token", "dev@my-rig", "--token-stdin", "--reason", "checked"]));
    expect(d.seen).toContainEqual({ path: "/api/sessions/dev%40my-rig/resume-token", status: 403 });
    expectHintUnder(out.stderr, `error: ${must(String(BODY["message"]).split(":")[0], "refusal message prefix")}`);
    expect(out.exitCode).toBe(1);
  });

  it("rig seat set-env-passthrough: prints the body's message, then the hint (human and --json)", async () => {
    const d = daemon();
    const human = await run(() => seatCommand(d.deps).parseAsync(["node", "seat", "set-env-passthrough", "dev@my-rig", "--env", "TYPESAFE_API_KEY", "--reason", "qfjq"]));
    expect(d.seen).toContainEqual({ path: "/api/seat/set-env-passthrough/dev%40my-rig", status: 403 });
    expectHintUnder(human.stderr, must(String(BODY["message"]).split(":")[0], "refusal message prefix"));
    expect(human.exitCode).toBe(1);

    const json = await run(() => seatCommand(d.deps).parseAsync(["node", "seat", "set-env-passthrough", "dev@my-rig", "--env", "TYPESAFE_API_KEY", "--reason", "qfjq", "--json"]));
    expect(json.stdout.map((line) => JSON.parse(line) as unknown)).toEqual([{ ...BODY, ok: false }]);
    expect(json.stderr.filter((line) => line.startsWith("what to do:"))).toEqual([HINT]);
    expect(json.exitCode).toBe(1);
  });

  it("rig seat set-code-mode: prints the body's message, then the hint (human and --json)", async () => {
    const d = daemon();
    const human = await run(() => seatCommand(d.deps).parseAsync(["node", "seat", "set-code-mode", "dev@my-rig", "on", "--reason", "q0ygw5"]));
    expect(d.seen).toContainEqual({ path: "/api/seat/set-code-mode/dev%40my-rig", status: 403 });
    expectHintUnder(human.stderr, must(String(BODY["message"]).split(":")[0], "refusal message prefix"));
    expect(human.exitCode).toBe(1);

    const json = await run(() => seatCommand(d.deps).parseAsync(["node", "seat", "set-code-mode", "dev@my-rig", "on", "--reason", "q0ygw5", "--json"]));
    expect(json.stdout.map((line) => JSON.parse(line) as unknown)).toEqual([{ ...BODY, ok: false }]);
    expect(json.stderr.filter((line) => line.startsWith("what to do:"))).toEqual([HINT]);
    expect(json.exitCode).toBe(1);
  });

  it("rig context check: prints the guided refusal message, then the hint (human and --json)", async () => {
    const d = daemon();
    const human = await run(() => contextCommand(d.deps).parseAsync(["node", "context", "check"]));
    expect(d.seen).toContainEqual({ path: "/api/context-packs/library/escaping-atoms", status: 403 });
    expectHintUnder(human.stderr.flatMap((line) => line.split("\n")), "Daemon refused the request (HTTP 403, outside_tailnet)");
    expect(human.exitCode).toBe(1);

    const json = await run(() => contextCommand(d.deps).parseAsync(["node", "context", "check", "--json"]));
    expect(json.stdout.map((line) => JSON.parse(line) as unknown)).toEqual([{ ...BODY, ok: false }]);
    expect(json.stderr.filter((line) => line.startsWith("what to do:"))).toEqual([HINT]);
    expect(json.exitCode).toBe(1);
  });

  it("rig walk: a refused record probe stops before sending with the hint", async () => {
    const d = daemon();
    const deps: WalkDeps = { ...d.deps, sleep: () => Promise.resolve(), fileExists: () => true, readFile: () => "piece one" };
    const out = await run(() => walkCommand(deps).parseAsync(["node", "walk", "dev@my-rig", "--through", "one.md", "--pace", "0ms"]));
    expect(d.seen).toEqual([{ path: "/api/sessions/dev%40my-rig/generation-record", status: 403 }]);
    expectHintUnder(out.stderr, "Daemon refused the request (HTTP 403, outside_tailnet)");
    expect(out.exitCode).toBe(1);
  });
});

describe("workspaces-cmkn: refusalHintLine reads the body's what_to_do and nothing else", () => {
  it.each([
    ["a body with what_to_do", { error: "unauthorized", what_to_do: "Do the thing." }, "what to do: Do the thing."],
    ["surrounding whitespace is trimmed", { what_to_do: "  Do the thing.\n" }, "what to do: Do the thing."],
    ["no what_to_do", { error: "unauthorized", message: "Terminal auth failed: x" }, null],
    ["an empty what_to_do", { what_to_do: "   " }, null],
    ["a non-string what_to_do", { what_to_do: 7 }, null],
    ["null", null, null],
    ["a string body", "unauthorized", null],
    ["undefined", undefined, null],
  ])("%s", (_label, body, expected) => {
    expect(refusalHintLine(body)).toBe(expected);
  });
});

describe("workspaces-yvkm: classify daemon callers and guard the existing call-site baseline", () => {
  interface AuditRow { file: string; line: number; site: string; classification: string; follow_up_surface?: unknown; resolution?: unknown; status?: string }
  const auditDigest = (rows: AuditRow[]) => createHash("sha256")
    .update(rows.map((row) => JSON.stringify([row.file, row.line, row.site, row.classification, row.follow_up_surface ?? null])).sort().join("\n"), "utf8").digest("hex");

  it("detects a lost occurrence reassigned to another follow-up surface", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const rows = (JSON.parse(fs.readFileSync(path.join(root, "packages/cli/test/fixtures/refusal-hint-occurrences.json"), "utf8")) as { occurrences: AuditRow[] }).occurrences;
    const index = rows.findIndex((row) => row.classification === "hint lost" && row.follow_up_surface === "shared-cli");
    expect(index).toBeGreaterThanOrEqual(0);
    expect(rows.some((row) => row.follow_up_surface === "tui")).toBe(true);
    const reassigned = rows.map((row, i) => i === index ? { ...row, follow_up_surface: "tui" } : row);
    expect(auditDigest(reassigned)).not.toBe(auditDigest(rows));
  });
  it("keeps the node advice lookup classified as passive until its refusal handling changes", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const fixture = JSON.parse(fs.readFileSync(path.join(root, "packages/cli/test/fixtures/refusal-hint-occurrences.json"), "utf8")) as {
      occurrences: { file: string; line: number; site: string; classification: string; resolution?: string }[];
    };
    const rows = fixture.occurrences.filter(row => row.file === "packages/cli/src/commands/ps.ts" && row.line === 1294 && row.site === "handleNodes:fetchAdviceRigs");
    expect(rows).toEqual([expect.objectContaining({
      classification: "hint lost",
      resolution: "Passive optional advice lookup; a failed lookup falls back to the exact rig ID without changing or blocking the node listing.",
    })]);
  });

  it("keeps every audited occurrence classified and every loss accounted for", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const rows = (JSON.parse(fs.readFileSync(path.join(root, "packages/cli/test/fixtures/refusal-hint-occurrences.json"), "utf8")) as { occurrences: AuditRow[] }).occurrences;
    const census = JSON.parse(fs.readFileSync(path.join(root, "packages/cli/test/fixtures/refusal-hint-sites.json"), "utf8")) as Record<string, number>;
    const counts: Record<string, number> = {};
    for (const row of rows) {
      const key = `${row.file}:${row.site}`;
      counts[key] = (counts[key] ?? 0) + 1;
      expect(["hint kept", "hint lost", "not applicable"]).toContain(row.classification);
      if (row.site.endsWith(":fetch#stored")) {
        if (row.resolution !== undefined) {
          expect(row.status).toBe("resolved");
          expect(row.resolution).toEqual(expect.any(String));
        } else {
          expect(row.status).toBe("open");
          expect(row.follow_up_surface).toEqual(expect.any(String));
        }
      }
      if (row.classification === "hint lost") {
        const surface = Object.hasOwn(row, "follow_up_surface");
        const resolved = Object.hasOwn(row, "resolution");
        expect(Number(surface) + Number(resolved), `${row.file}:${String(row.line)}:${row.site}`).toBe(1);
        if (surface) expect(row.follow_up_surface).toEqual(expect.any(String));
        if (resolved) expect(row.resolution).toEqual(expect.any(String));
        expect(surface ? row.follow_up_surface : row.resolution).not.toBe("");
      }
    }
    expect(counts).toEqual(census);

    // The audited base classifications are pinned per occurrence, not merely by their grand totals.
    // workspaces-pna8 re-keyed the send.ts effect-check sites the PaneEffectTransport port moved (verdicts carried over)
    // and classified its three http host sites; since the g6os rebase (ruling A) the http capture site keeps the hint;
    // workspaces-fr8q re-classified the local capture site (capture:post) as kept, which it has been since g6os;
    // workspaces-qfjq.3 classified seat.ts:1198 (set-env-passthrough -> runLifecycleVerb) as hint kept;
    // workspaces-h07j classified context.ts:956 (contextCommand:getClient, not applicable) and context.ts:957 (contextCommand:get -> throwIfGuidedRefusal/handleContextError, hint kept);
    // workspaces-cxgju classified adapters/edg-http-reporter.ts:52 (report:post, not applicable: best-effort report whose failure never alters local outcome; prior digest 517edc7453aff55eafecd4830b8a68e69aca84b46b0af7b19aabfdea8e0e8cef);
    // workspaces-aw5h9 classified usage.ts:405 (usageCommand:getDeps, not applicable) and usage.ts:409 (usageCommand:get -> handleHttpError, hint kept) for `rig usage edg`;
    // workspaces-q0ygw.5 classified seat.ts:1296 (set-code-mode -> runLifecycleVerb, hint kept; prior digest b6e9fbd6e1d4116d214e4dd861e8e953e073a708b8ece227d7e543a86f85c895);
    // workspaces-q082e classified usage.ts:479 (usageCommand:get -> handleHttpError, hint kept) for `rig usage edg --graphs` (prior digest 6695cf1d22de46fce1e6c8b272959a62f6f92d775691c8023c4a6de0dc3667db);
    // workspaces-8fw0g classified tui daemon-client.ts:462 (graphsSummary:fetch#stored -> checkRefusal, hint kept / resolved), daemon-client.ts:467 (graphsSummary:checkRefusal, not applicable), and hydrate.ts:483 (hydrateSnapshot:graphsSummary, not applicable; prior digest 1398880205211c4683f22f074f2c6529675d22a0bf98f5157447e1f58e866509).
    // workspaces-fuenh classified auth.ts:107/149/200 (getStatusDeps/realDeps, not applicable), auth.ts:151 (runRemoteHttpOp -> printJsonRefusal/emitRemoteHttpFailure, hint kept), auth.ts:205 (get -> reportGuidedRedirect/printJsonRefusal/printRefusalHint, hint kept), and index.ts:240 (createProgram:authCommand, not applicable; prior digest a173531b1e0f69f8ca05e437743102fd25c294fb6f943dfa9326ad59c8b0187d).
    expect(auditDigest(rows))
      .toBe("8a482e033777a385458226dfe1d6d93b1d712b53388fab6bb0286e0c5be7dd1e");

    // These are the base call sites repaired by t0hf and its follow-up units.
    const resolved = rows.filter((row) => row.resolution !== undefined)
      .map((row) => `${row.file}:${String(row.line)}:${row.site}`).sort();
    const seat = "packages/cli/src/commands/seat.ts";
    const rig = "packages/cli/src/commands/rig.ts";
    expect(resolved).toEqual([
      "packages/tui/src/terminals/terminal-model.ts:46:readTerminals:terminalViews",
      "packages/tui/src/terminals/terminal-model.ts:53:readTerminals:previewTerminal",
      "packages/tui/src/daemon-client.ts:202:humanUpdates:get",
      "packages/tui/src/daemon-client.ts:203:connections:get",
      "packages/tui/src/daemon-client.ts:204:slackManifest:get",
      "packages/tui/src/daemon-client.ts:206:fileRoots:get",
      "packages/tui/src/daemon-client.ts:290:healthFindings:get",
      "packages/tui/src/daemon-client.ts:298:restoreFleet:post",
      "packages/tui/src/daemon-client.ts:302:restoreFleetStatus:get",
      "packages/tui/src/daemon-client.ts:306:cancelRestoreFleet:post",
      "packages/tui/src/daemon-client.ts:314:rigGraph:get",
      "packages/tui/src/daemon-client.ts:317:ps:get",
      "packages/tui/src/daemon-client.ts:320:rigsSummary:get",
      "packages/tui/src/daemon-client.ts:323:rigNodes:get",
      "packages/tui/src/daemon-client.ts:326:reviewAgents:get",
      "packages/tui/src/daemon-client.ts:331:specsLibrary:get",
      "packages/tui/src/daemon-client.ts:334:rigSpec:get",
      "packages/tui/src/daemon-client.ts:339:specLibraryReview:get",
      "packages/tui/src/daemon-client.ts:344:projects:get",
      "packages/tui/src/daemon-client.ts:349:scopesDetailed:get",
      "packages/tui/src/daemon-client.ts:355:execution:get",
      "packages/tui/src/daemon-client.ts:360:sliceDetail:get",
      "packages/tui/src/daemon-client.ts:368:queueRecentTransitions:get",
      "packages/tui/src/daemon-client.ts:372:queueAttention:get",
      "packages/tui/src/daemon-client.ts:379:queueBlocked:get",
      "packages/tui/src/daemon-client.ts:386:queueInProgress:get",
      "packages/tui/src/daemon-client.ts:394:queuePending:get",
      "packages/tui/src/daemon-client.ts:402:queueRecentlyFinished:get",
      "packages/tui/src/daemon-client.ts:409:humanAttention:get",
      "packages/tui/src/daemon-client.ts:412:queueItem:get",
      "packages/tui/src/daemon-client.ts:415:reviewRig:get",
      "packages/tui/src/daemon-client.ts:418:reviewFleet:get",
      "packages/tui/src/daemon-client.ts:421:attentionAggregate:get",
      "packages/tui/src/daemon-client.ts:425:parkedDiagnosis:get",
      "packages/tui/src/daemon-client.ts:428:rigStatus:get",
      "packages/tui/src/daemon-client.ts:434:streamList:get",
      "packages/tui/src/daemon-client.ts:438:streamLatest:get",
      "packages/tui/src/daemon-client.ts:444:terminalViews:get",
      "packages/tui/src/daemon-client.ts:453:previewTerminal:get",
      "packages/tui/src/daemon-client.ts:456:openTerminal:post",
      "packages/tui/src/daemon-client.ts:464:launchNode:post",
      "packages/tui/src/hydrate.ts:420:hydrateSnapshot:readFile",
      "packages/tui/src/hydrate.ts:464:hydrateSnapshot:readTerminals",
      "packages/tui/src/hydrate.ts:510:hydrateSnapshot:connections",
      "packages/tui/src/hydrate.ts:560:hydrateSnapshot:slackManifest",
      "packages/tui/src/hydrate.ts:590:hydrateSnapshot:queueItem",
      "packages/tui/src/startup.ts:49:open:refresh",
      "packages/tui/src/startup.ts:60:refresh:rigsSummary",
      "packages/tui/src/startup.ts:83:refresh:readRig",
      "packages/tui/src/startup.ts:96:readRig:startupRequest",
      "packages/tui/src/startup.ts:133:key:refresh",
      "packages/tui/src/startup.ts:153:key:refresh",
      "packages/tui/src/startup.ts:158:key:startupRequest",
      "packages/tui/src/startup.ts:164:key:startupRequest",
      "packages/tui/src/startup.ts:165:key:readRig",
      "packages/tui/src/startup.ts:170:key:readRig",
      "packages/tui/src/startup.ts:176:key:startupRequest",
      "packages/tui/src/startup.ts:177:key:readRig",
      "packages/tui/src/startup.ts:185:key:readRig",
      "packages/tui/src/startup.ts:190:key:launch",
      "packages/tui/src/startup.ts:198:key:launch",
      "packages/tui/src/startup.ts:202:key:launch",
      "packages/tui/src/startup.ts:211:launch:startupRequest",
      "packages/tui/src/startup.ts:218:launch:readRig",
      "packages/tui/src/startup.ts:223:launch:readRig",
      "packages/tui/src/main.ts:154:enableLive:openFleetEvents",
      "packages/tui/src/main.ts:430:executeAct:launchNode",
      "packages/tui/src/page-read.ts:33:fetch:fetch#stored",
      "packages/tui/src/daemon-client.ts:126:openFleetEvents:fetch#stored",
      "packages/tui/src/daemon-client.ts:143:get:fetch#stored",
      "packages/tui/src/daemon-client.ts:160:post:fetch#stored",
      "packages/tui/src/daemon-client.ts:182:configBrowser:fetch#stored",
      "packages/tui/src/daemon-client.ts:212:readFile:fetch#stored",
      "packages/tui/src/daemon-client.ts:232:providerStatus:fetch#stored",
      "packages/tui/src/daemon-client.ts:251:usageAcrossHosts:fetch#stored",
      "packages/tui/src/daemon-client.ts:272:usageCost:fetch#stored",
      "packages/tui/src/daemon-client.ts:462:graphsSummary:fetch#stored",
      `packages/cli/src/mcp-server.ts:351:createMcpServer:get`, `packages/cli/src/mcp-server.ts:385:createMcpServer:get`,
      "packages/cli/src/commands/edge.ts:25:connect:resolveRigHandle",
      "packages/cli/src/commands/edge.ts:43:edgeCommand:connect",
      "packages/cli/src/commands/edge.ts:61:edgeCommand:connect",
      "packages/cli/src/commands/spec-source.ts:21:resolveRig:resolveRigHandle",
      "packages/cli/src/rig-handle.ts:80:resolveRigHandle:get",
      "packages/cli/src/rig-folder.ts:70:inferRigFromFolder:get",
      "packages/cli/src/rig-folder.ts:80:inferRigFromFolder:get",
      "packages/cli/src/remote-host-ops.ts:101:resolveRemoteRigId:runRemoteHttpOp",
      "packages/cli/src/context-resolve.ts:32:resolveContextRef:get",
      "packages/cli/src/commands/send.ts:604:sendCommand:resolveContextRef",
      "packages/cli/src/commands/broadcast.ts:106:broadcastCommand:resolveContextRef",
      "packages/cli/src/commands/queue.ts:873:queueCommand:resolveContextRef",
      "packages/cli/src/daemon-lifecycle.ts:1444:waitForKernelReady:homeFetch",
      "packages/cli/src/fresh-seat-accept.ts:42:launchAcceptedFreshSeats:post",
      "packages/cli/src/worktree-seat-inventory.ts:49:<module>:get",
      `${rig}:48:rigCommand:get`, `${rig}:58:rigCommand:getText`,
      `${seat}:562:seatCommand:get`, `${seat}:608:seatCommand:runSeatHandover`, `${seat}:654:seatCommand:post`,
      `${seat}:746:runLifecycleVerb:post`, `${seat}:750:runLifecycleVerb:post`, `${seat}:751:runLifecycleVerb:post`,
      `${seat}:815:seatCommand:runLifecycleVerb`, `${seat}:845:seatCommand:runLifecycleVerb`, `${seat}:886:seatCommand:runLifecycleVerb`,
      `${seat}:931:seatCommand:runLifecycleVerb`, `${seat}:977:seatCommand:runLifecycleVerb`, `${seat}:1012:seatCommand:get`,
      `${seat}:1040:seatCommand:runLifecycleVerb`, `${seat}:1121:seatCommand:runLifecycleVerb`, `${seat}:1184:seatCommand:runLifecycleVerb`,
      `${seat}:1243:seatCommand:runLifecycleVerb`, `${seat}:1251:seatCommand:runLifecycleVerb`, `${seat}:1263:seatCommand:runLifecycleVerb`,
      `${seat}:1292:seatCommand:runLifecycleVerb`, `${seat}:1335:seatCommand:runLifecycleVerb`, `${seat}:1479:runSeatHandover:post`,
      `${seat}:1480:runSeatHandover:post`, `${seat}:1561:handoverCommand:runSeatHandover`,
      "packages/cli/src/commands/daemon.ts:347:daemonCommand:waitForKernelReady",
      "packages/cli/src/commands/status.ts:78:statusCommand:get",
      "packages/cli/src/commands/status.ts:79:statusCommand:get",
      "packages/cli/src/commands/snapshot.ts:28:snapshotCommand:post",
      "packages/cli/src/commands/snapshot.ts:54:snapshotCommand:get",
      "packages/cli/src/commands/archive.ts:41:archiveCommand:post",
      "packages/cli/src/commands/unarchive.ts:33:unarchiveCommand:post",
      "packages/cli/src/commands/parked.ts:78:parkedCommand:get",
      "packages/cli/src/commands/rig.ts:284:rigCommand:postText",
      "packages/cli/src/commands/release.ts:32:releaseCommand:post",
      "packages/cli/src/commands/remove.ts:31:removeCommand:delete",
      "packages/cli/src/commands/shrink.ts:67:shrinkCommand:delete",
      "packages/cli/src/commands/seat.ts:450:seatCommand:get",
      "packages/cli/src/commands/seat.ts:472:seatCommand:get",
      "packages/cli/src/commands/seat.ts:496:seatCommand:get",
      "packages/cli/src/commands/seat.ts:1405:seatCommand:get",
      "packages/cli/src/commands/seat.ts:1415:seatCommand:post",
      "packages/cli/src/commands/import.ts:86:importCommand:postText",
      "packages/cli/src/commands/import.ts:105:importCommand:postText",
      "packages/cli/src/commands/import.ts:139:importCommand:postText",
      "packages/cli/src/commands/import.ts:166:importCommand:postText",
      "packages/cli/src/commands/import.ts:201:importCommand:postText",
      "packages/cli/src/commands/bootstrap.ts:61:bootstrapCommand:resolveLibrarySpec",
      "packages/cli/src/commands/bootstrap.ts:88:bootstrapCommand:post",
      "packages/cli/src/commands/bootstrap.ts:126:bootstrapCommand:post",
      "packages/cli/src/commands/expand.ts:72:expandCommand:post",
      "packages/cli/src/commands/add.ts:125:addMemberCommand:resolveRigHandle",
      "packages/cli/src/commands/add.ts:153:addMemberCommand:post",
      "packages/cli/src/commands/create.ts:45:createCommand:resolveDefaultAgentRef",
      "packages/cli/src/commands/create.ts:72:createCommand:postText",
      "packages/cli/src/commands/grow.ts:108:growCommand:get",
      "packages/cli/src/commands/grow.ts:145:growCommand:resolveDefaultAgentRef",
      "packages/cli/src/commands/grow.ts:173:growCommand:post",
      "packages/cli/src/commands/grow.ts:204:growCommand:post",
      "packages/cli/src/commands/fork.ts:86:forkCommand:post",
      "packages/cli/src/commands/restore.ts:40:restoreCommand:post",
      "packages/cli/src/commands/restore.ts:135:restoreCommand:get",
      "packages/cli/src/commands/up.ts:166:upCommand:importGitHubBundle",
      "packages/cli/src/commands/up.ts:171:upCommand:post",
      "packages/cli/src/commands/up.ts:176:upCommand:post",
      "packages/cli/src/commands/up.ts:228:upCommand:runRemoteHttpOp",
      "packages/cli/src/commands/up.ts:231:upCommand:runRemoteHttpOp",
      "packages/cli/src/commands/up.ts:302:fetchRigSummaries:get",
      "packages/cli/src/commands/up.ts:315:refuseArchivedName:fetchRigSummaries",
      "packages/cli/src/commands/up.ts:319:refuseArchivedName:get",
      "packages/cli/src/commands/up.ts:359:upCommand:refuseArchivedName",
      "packages/cli/src/commands/up.ts:363:upCommand:resolveLibrarySpec",
      "packages/cli/src/commands/up.ts:366:upCommand:fetchRigSummaries",
      "packages/cli/src/commands/up.ts:370:upCommand:refuseArchivedName",
      "packages/cli/src/commands/up.ts:405:upCommand:fetchRigSummaries",
      "packages/cli/src/commands/up.ts:414:upCommand:fetchRigSummaries",
      "packages/cli/src/commands/up.ts:450:upCommand:get",
      "packages/cli/src/commands/up.ts:486:upCommand:post",
      "packages/cli/src/commands/up.ts:496:upCommand:post",
      "packages/cli/src/commands/up.ts:535:upCommand:post",
      "packages/cli/src/commands/up.ts:543:upCommand:post",
      "packages/cli/src/commands/up.ts:765:upCommand:launchAcceptedFreshSeats",
      "packages/cli/src/commands/down.ts:112:downCommand:resolveRemoteRigId",
      "packages/cli/src/commands/down.ts:121:downCommand:runRemoteHttpOp",
      "packages/cli/src/commands/down.ts:125:downCommand:runRemoteHttpOp",
      "packages/cli/src/commands/down.ts:149:downCommand:inferRigFromFolder",
      "packages/cli/src/commands/down.ts:174:downCommand:resolveRigHandle",
      "packages/cli/src/commands/down.ts:213:downCommand:get",
      "packages/cli/src/commands/down.ts:218:downCommand:post",
      "packages/cli/src/commands/start.ts:258:startCommand:waitForKernelReady",
      "packages/cli/src/commands/start.ts:293:startCommand:get",
      "packages/cli/src/commands/start.ts:315:startCommand:post",
      "packages/cli/src/commands/start.ts:324:startCommand:get",
      "packages/cli/src/commands/start.ts:437:rigHandle:fetchAdviceRigs",
      "packages/cli/src/commands/start.ts:441:startCommand:get",
      "packages/cli/src/commands/start.ts:453:startCommand:post",
      "packages/cli/src/commands/start.ts:512:startCommand:launchAcceptedFreshSeats",
      "packages/cli/src/commands/start.ts:512:startCommand:rigHandle",
      "packages/cli/src/commands/start.ts:526:startCommand:rigHandle",
      "packages/cli/src/commands/launch.ts:172:launchCommand:runRemoteHttpOp",
      "packages/cli/src/commands/launch.ts:182:launchCommand:runRemoteHttpOp",
      "packages/cli/src/commands/launch.ts:237:launchCommand:get",
      "packages/cli/src/commands/launch.ts:252:launchCommand:postLaunch",
      "packages/cli/src/commands/launch.ts:343:launchCommand:postLaunch",
      "packages/cli/src/commands/host.ts:538:hostCommand:post",
      "packages/cli/src/commands/host.ts:588:hostCommand:post",
      "packages/cli/src/commands/usage.ts:156:usageCommand:get",
      "packages/cli/src/commands/usage.ts:206:usageCommand:get",
      "packages/cli/src/commands/usage.ts:241:usageCommand:get",
      "packages/cli/src/commands/health.ts:218:readSelfSeatId:get",
      "packages/cli/src/commands/health.ts:394:healthCommand:get",
      "packages/cli/src/commands/health.ts:415:healthCommand:get",
      "packages/cli/src/commands/doctor.ts:462:fetchProtectedDoctorHostRows:homeFetch",
      "packages/cli/src/commands/doctor.ts:495:doctorCommand:fetchProtectedDoctorHostRows",
      "packages/cli/src/commands/doctor.ts:501:doctorCommand:homeFetch",
      "packages/cli/src/commands/doctor.ts:502:doctorCommand:fetch",
      "packages/cli/src/commands/doctor.ts:507:doctorCommand:fetch",
      "packages/cli/src/commands/db.ts:74:dbCommand:get",
      "packages/cli/src/commands/edge.ts:45:edgeCommand:post",
      "packages/cli/src/commands/edge.ts:63:edgeCommand:get",
      "packages/cli/src/shared-tui.ts:17:sharedTuiTarget:get",
      "packages/cli/src/shared-tui.ts:23:sharedTuiTarget:get",
      "packages/cli/src/commands/tui.ts:90:tuiCommand:sharedTuiTarget",
      "packages/cli/src/commands/ps.ts:1013:psCommand:runFanOutPs",
      "packages/cli/src/commands/ps.ts:1018:psCommand:runCrossHostPs",
      "packages/cli/src/commands/ps.ts:1028:psCommand:handleResources",
      "packages/cli/src/commands/ps.ts:1032:psCommand:handleNodes",
      "packages/cli/src/commands/ps.ts:1039:psCommand:get",
      "packages/cli/src/commands/ps.ts:1199:handleNodes:get",
      "packages/cli/src/commands/ps.ts:1219:handleNodes:get",
      "packages/cli/src/commands/ps.ts:1294:handleNodes:fetchAdviceRigs",
      "packages/cli/src/commands/ps.ts:1521:runCrossHostPs:runHttpPs",
      "packages/cli/src/commands/ps.ts:1590:runHttpPs:handleResources",
      "packages/cli/src/commands/ps.ts:1594:runHttpPs:handleNodes",
      "packages/cli/src/commands/ps.ts:1598:runHttpPs:get",
      "packages/cli/src/commands/ps.ts:1716:runFanOutPs:get",
      "packages/cli/src/commands/ps.ts:1730:runFanOutPs:get",
      "packages/cli/src/commands/ps.ts:1823:handleResources:get",
      "packages/cli/src/commands/project-worker.ts:39:prepareWorker:get",
      "packages/cli/src/commands/project-worker.ts:55:prepareWorker:get",
      "packages/cli/src/commands/project-worker.ts:64:runProjectWake:prepareWorker",
      "packages/cli/src/commands/project-worker.ts:68:get:get",
      "packages/cli/src/commands/project-worker.ts:69:post:post",
      "packages/cli/src/commands/project-worker.ts:82:runProjectWake:post",
      "packages/cli/src/commands/project-worker.ts:83:runProjectWake:get",
      "packages/cli/src/commands/project-worker.ts:84:runProjectWake:post",
      "packages/cli/src/commands/project-worker.ts:87:runProjectWake:get",
      "packages/cli/src/commands/project-worker.ts:88:runProjectWake:post",
      "packages/cli/src/commands/project-worker.ts:89:runProjectWake:post",
      "packages/cli/src/commands/project-worker.ts:90:runProjectWake:post",
      "packages/cli/src/commands/project-worker.ts:92:runProjectWake:post",
      "packages/cli/src/commands/project-worker.ts:93:runProjectWake:get",
      "packages/cli/src/commands/project.ts:123:projectCommand:runProjectWake",
      "packages/cli/src/commands/project.ts:126:projectCommand:prepareWorker",
      "packages/cli/src/commands/whoami.ts:309:whoamiCommand:runFanOutWhoami",
      "packages/cli/src/commands/whoami.ts:314:whoamiCommand:runCrossHostWhoami",
      "packages/cli/src/commands/whoami.ts:349:whoamiCommand:get",
      "packages/cli/src/commands/whoami.ts:484:runCrossHostWhoami:runHttpWhoami",
      "packages/cli/src/commands/whoami.ts:530:runHttpWhoami:get",
      "packages/cli/src/commands/whoami.ts:538:runHttpWhoami:get",
      "packages/cli/src/commands/whoami.ts:612:runFanOutWhoami:get",
      "packages/cli/src/commands/whoami.ts:616:runFanOutWhoami:get",
      "packages/cli/src/commands/ask.ts:156:askCommand:post",
      "packages/cli/src/commands/chatroom.ts:128:chatroomCommand:resolveRigId",
      "packages/cli/src/commands/chatroom.ts:138:chatroomCommand:post",
      "packages/cli/src/commands/chatroom.ts:170:chatroomCommand:resolveRigId",
      "packages/cli/src/commands/chatroom.ts:185:chatroomCommand:get",
      "packages/cli/src/commands/chatroom.ts:229:chatroomCommand:resolveRigId",
      "packages/cli/src/commands/chatroom.ts:331:chatroomCommand:resolveRigId",
      "packages/cli/src/commands/chatroom.ts:339:chatroomCommand:post",
      "packages/cli/src/commands/chatroom.ts:378:chatroomCommand:resolveRigId",
      "packages/cli/src/commands/chatroom.ts:419:chatroomCommand:get",
      "packages/cli/src/commands/chatroom.ts:475:chatroomCommand:resolveRigId",
      "packages/cli/src/commands/chatroom.ts:482:chatroomCommand:post",
      "packages/cli/src/commands/chatroom.ts:79:resolveRigId:get",
      "packages/cli/src/commands/compact-plan.ts:432:compactPlanCommand:get",
      "packages/cli/src/commands/compact-plan.ts:473:compactPlanCommand:get",
      "packages/cli/src/commands/proof.ts:148:proofCommand:get",
      "packages/cli/src/commands/proof.ts:169:proofCommand:get",
      "packages/cli/src/commands/proof.ts:182:proofCommand:post",
      "packages/cli/src/commands/queue.ts:236:waitForDeliveryOutcome:get",
      "packages/cli/src/commands/queue.ts:948:queueCommand:waitForDeliveryOutcome",
      "packages/cli/src/commands/send.ts:1240:runHttpHostSend:httpHostPaneEffectTransport",
      "packages/cli/src/commands/send.ts:1379:runFanOutSend:localPaneEffectTransport",
      "packages/cli/src/commands/send.ts:654:sendCommand:localPaneEffectTransport",
      "packages/cli/src/commands/send.ts:787:submitStaged:post",
      "packages/cli/src/commands/send.ts:804:submitStaged:runRemoteHttpOp",
      "packages/cli/src/commands/slack.ts:199:slackCommand:get",
      "packages/cli/src/commands/walk.ts:127:walkCommand:resolveProfilePieces",
      "packages/cli/src/commands/walk.ts:141:walkCommand:resolveRefPieces",
      "packages/cli/src/commands/walk.ts:219:walkCommand:readRecord",
      "packages/cli/src/commands/walk.ts:268:pollConsumed:readRecord",
      "packages/cli/src/commands/walk.ts:280:walkCommand:pollConsumed",
      "packages/cli/src/commands/walk.ts:288:walkCommand:post",
      "packages/cli/src/commands/walk.ts:298:walkCommand:post",
      "packages/cli/src/commands/walk.ts:308:walkCommand:pollConsumed",
      "packages/cli/src/commands/walk.ts:325:walkCommand:readRecord",
      "packages/cli/src/commands/walk.ts:385:resolveProfilePieces:get",
      "packages/cli/src/commands/walk.ts:406:resolveRefPieces:get",
      "packages/cli/src/commands/package.ts:27:packageCommand:post",
      "packages/cli/src/commands/package.ts:67:packageCommand:post",
      "packages/cli/src/commands/package.ts:131:packageCommand:post",
      "packages/cli/src/commands/package.ts:218:packageCommand:post",
      "packages/cli/src/commands/package.ts:255:packageCommand:get",
      "packages/cli/src/commands/bundle.ts:102:bundleCommand:importGitHubBundle",
      "packages/cli/src/commands/bundle.ts:158:bundleCommand:post",
      "packages/cli/src/commands/bundle.ts:229:bundleCommand:importGitHubBundle",
      "packages/cli/src/commands/bundle.ts:240:bundleCommand:post",
      "packages/cli/src/commands/bundle.ts:293:bundleCommand:importGitHubBundle",
      "packages/cli/src/commands/bundle.ts:304:bundleCommand:post",
      "packages/cli/src/commands/bundle.ts:316:bundleCommand:post",
      "packages/cli/src/commands/bundle.ts:392:bundleCommand:get",
      "packages/cli/src/commands/specs.ts:152:resolveLibrarySpec:get",
      "packages/cli/src/commands/specs.ts:224:specsCommand:get",
      "packages/cli/src/commands/specs.ts:256:specsCommand:resolveLibrarySpec",
      "packages/cli/src/commands/specs.ts:284:specsCommand:resolveLibrarySpec",
      "packages/cli/src/commands/specs.ts:285:specsCommand:get",
      "packages/cli/src/commands/specs.ts:329:specsCommand:post",
      "packages/cli/src/commands/specs.ts:331:specsCommand:post",
      "packages/cli/src/commands/specs.ts:343:specsCommand:post",
      "packages/cli/src/commands/specs.ts:373:specsCommand:post",
      "packages/cli/src/commands/specs.ts:396:specsCommand:resolveLibrarySpec",
      "packages/cli/src/commands/specs.ts:397:specsCommand:delete",
      "packages/cli/src/commands/specs.ts:427:specsCommand:resolveLibrarySpec",
      "packages/cli/src/commands/specs.ts:428:specsCommand:post",
      "packages/cli/src/commands/requirements.ts:30:requirementsCommand:post",
      "packages/cli/src/commands/scope.ts:2044:buildApproveCommand:post",
      "packages/cli/src/commands/gateway.ts:54:daemonHumanReadiness:get",
      "packages/cli/src/commands/gateway.ts:98:daemonQueueRows:get",
      "packages/cli/src/commands/agent.ts:48:agentCommand:postText",
      "packages/cli/src/commands/workflow-follow.ts:199:followInstance:homeFetch",
      "packages/cli/src/commands/provider.ts:294:statusAcrossHosts:post",
      "packages/cli/src/commands/provider.ts:315:statusAcrossHosts:get",
      "packages/cli/src/commands/provider.ts:339:read:get",
      "packages/cli/src/commands/provider.ts:364:providerCommand:statusAcrossHosts",
      "packages/cli/src/commands/provider.ts:376:providerCommand:post",
      "packages/cli/src/commands/provider.ts:414:providerCommand:get",
      "packages/cli/src/commands/provider.ts:433:providerCommand:read",
      "packages/cli/src/commands/provider.ts:450:providerCommand:get",
      "packages/cli/src/commands/provider.ts:470:providerCommand:post",
      "packages/cli/src/commands/telemetry.ts:47:read:get",
      "packages/cli/src/commands/telemetry.ts:80:telemetryCommand:read",
      "packages/cli/src/commands/telemetry.ts:84:telemetryCommand:read",
      "packages/cli/src/commands/telemetry.ts:86:telemetryCommand:read",
      "packages/cli/src/commands/topology-default-agent.ts:13:resolveDefaultAgentRef:get",
      "packages/cli/src/commands/env.ts:27:resolveRigId:get",
      "packages/cli/src/commands/env.ts:49:envCommand:resolveRigId",
      "packages/cli/src/commands/env.ts:53:envCommand:get",
      "packages/cli/src/commands/env.ts:106:envCommand:resolveRigId",
      "packages/cli/src/commands/env.ts:113:envCommand:get",
      "packages/cli/src/commands/env.ts:137:envCommand:resolveRigId",
      "packages/cli/src/commands/env.ts:141:envCommand:post",
      "packages/cli/src/commands/context.ts:224:resolvePack:get",
      "packages/cli/src/commands/context.ts:232:resolvePack:get",
      "packages/cli/src/commands/context.ts:512:contextCommand:post",
      "packages/cli/src/commands/context.ts:542:contextCommand:get",
      "packages/cli/src/commands/context.ts:569:contextCommand:resolvePack",
      "packages/cli/src/commands/context.ts:605:contextCommand:resolvePack",
      "packages/cli/src/commands/context.ts:606:contextCommand:get",
      "packages/cli/src/commands/context.ts:646:contextCommand:get",
      "packages/cli/src/commands/context.ts:658:contextCommand:get",
      "packages/cli/src/commands/context.ts:662:contextCommand:get",
      "packages/cli/src/commands/context.ts:676:contextCommand:resolvePack",
      "packages/cli/src/commands/context.ts:678:contextCommand:get",
      "packages/cli/src/commands/context.ts:721:contextCommand:resolvePack",
      "packages/cli/src/commands/context.ts:746:contextCommand:get",
      "packages/cli/src/commands/context.ts:845:contextCommand:post",
      "packages/cli/src/commands/context.ts:929:contextCommand:post",
      "packages/cli/src/commands/context.ts:969:contextCommand:resolvePack",
      "packages/cli/src/commands/context.ts:975:contextCommand:post",
      "packages/cli/src/commands/context.ts:997:contextCommand:delete",
      "packages/cli/src/commands/plugin.ts:171:pluginCommand:get",
      "packages/cli/src/commands/plugin.ts:208:pluginCommand:get",
      "packages/cli/src/commands/plugin.ts:299:pluginCommand:get",
      "packages/cli/src/commands/skill.ts:126:skillCommand:get",
      "packages/cli/src/commands/agent-image.ts:90:resolveImage:get",
      "packages/cli/src/commands/agent-image.ts:97:resolveImage:get",
      "packages/cli/src/commands/agent-image.ts:151:agentImageCommand:get",
      "packages/cli/src/commands/agent-image.ts:181:agentImageCommand:resolveImage",
      "packages/cli/src/commands/agent-image.ts:220:agentImageCommand:resolveImage",
      "packages/cli/src/commands/agent-image.ts:221:agentImageCommand:get",
      "packages/cli/src/commands/agent-image.ts:279:agentImageCommand:post",
      "packages/cli/src/commands/agent-image.ts:308:agentImageCommand:resolveImage",
      "packages/cli/src/commands/agent-image.ts:314:agentImageCommand:delete",
      "packages/cli/src/commands/agent-image.ts:338:agentImageCommand:resolveImage",
      "packages/cli/src/commands/agent-image.ts:339:agentImageCommand:post",
      "packages/cli/src/commands/agent-image.ts:360:agentImageCommand:resolveImage",
      "packages/cli/src/commands/agent-image.ts:361:agentImageCommand:post",
      "packages/cli/src/commands/agent-image.ts:383:agentImageCommand:post",
      "packages/cli/src/commands/agent-image.ts:426:agentImageCommand:post",
      "packages/cli/src/commands/spec-source.ts:41:specSourceCommand:resolveRig",
      "packages/cli/src/commands/spec-source.ts:43:specSourceCommand:get",
      "packages/cli/src/commands/spec-source.ts:102:specSourceCommand:resolveRig",
    ].sort());
  });
  it.each(["get", "getText", "post", "postText", "postExpectText", "put", "delete", "homeFetch"])("recognises DaemonClient.%s", (method) => {
    expect(isDaemonMethod("packages/cli/src/client.ts", "DaemonClient", method)).toBe(true);
    expect(isDaemonMethod("packages/cli/src/client.ts", "UnrelatedClient", method)).toBe(false);
  });
  it("recognises TUI client calls and remote HTTP operations", () => {
    expect(isDaemonMethod("packages/tui/src/daemon-client.ts", "DaemonClient", "get")).toBe(true);
    expect(isRemoteDaemonOp("packages/cli/src/remote-host-ops.ts", "runRemoteHttpOp")).toBe(true);
    expect(isRemoteDaemonOp("packages/cli/src/remote-host-ops.ts", "other")).toBe(false);
  });
  it("counts client method values and bound methods and remote operation values", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const fixture = "packages/cli/test/fixtures/refusal-hint-reference.ts";
    const sites = daemonCalls(root, fixture).sites;
    expect(sites.get(`${fixture}:observe:get#reference`)).toBe(1);
    expect(sites.get(`${fixture}:observe:post#reference`)).toBe(1);
    expect(sites.get(`${fixture}:observe:getText#reference`)).toBe(1);
    expect(sites.get(`${fixture}:observe:homeFetch#reference`)).toBe(1);
    expect(sites.get(`${fixture}:observe:runRemoteHttpOp#reference`)).toBe(1);
    expect(sites.get(`${fixture}:observeNamespace:runRemoteHttpOp#reference`)).toBe(1);
    expect(sites.get(`${fixture}:observeAlias:runRemoteHttpOp#reference`)).toBe(1);
    expect(sites.get(`${fixture}:observeDynamic:runRemoteHttpOp#reference`)).toBe(1);
  });
  it.each(["get", "post", "getText"])("counts the wrapped %s call once without inventing a reference", (method) => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const fixture = "packages/cli/test/fixtures/refusal-hint-reference.ts";
    const sites = daemonCalls(root, fixture).sites;
    expect(sites.get(`${fixture}:wrappedCalls:${method}`)).toBe(1);
    expect(sites.has(`${fixture}:wrappedCalls:${method}#reference`)).toBe(false);
  });
  it("counts a NonNullExpression-wrapped call once without inventing a reference", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const fixture = "packages/cli/test/fixtures/refusal-hint-reference.ts";
    const text = [
      "import { DaemonClient } from \"../../src/client.js\";",
      "export function wrappedNonNull(client: DaemonClient) {",
      "  return (client.getText as typeof client.getText | undefined)!(\"/nonnull\");",
      "}",
    ].join("\n");
    const sites = daemonCalls(root, fixture, { file: fixture, text }).sites;
    expect(sites.get(`${fixture}:wrappedNonNull:getText`)).toBe(1);
    expect(sites.has(`${fixture}:wrappedNonNull:getText#reference`)).toBe(false);
  });
  // Retain the historical route and wrapper census alongside the typed daemon-call census.
  const SENDS_TOKEN = /\b(homeFetch|transportBroadcastOptions)\b/;
  const CALLS_GUARDED = /\/api\/(ask|host-readiness|terminal\/open|transcripts|transport|messages|compaction|startup)\b|\/api\/hosts\/(add|pair)(?![-.\w])|\/api\/mission-control\/(action|notifications\/test)\b|\/api\/rig-mode\/bindings\b|\/(spec-source|reconcile|clear-attention|resume-token|generation-record)(?![-.\w])|\/nodes\/[^"'`\n]*\/preview\b/;
  const EXEMPT: Record<string, string> = {
    "packages/cli/src/commands/daemon.ts": "internal health probes return status to the daemon lifecycle",
    "packages/cli/src/commands/host.ts": "the local health probe supplies bind information or returns no binding",
    "packages/cli/src/commands/workflow-follow.ts": "stream refusal falls back to a snapshot that prints its response body",
    "packages/cli/src/node-launchd-daemon.ts": "launchd polling returns an owned daemon state or times out",
    "packages/cli/src/client.ts": "defines homeFetch; it prints nothing",
    "packages/cli/src/fetch-with-timeout.ts": "returns the response to its caller, where refusal output is handled",
    "packages/cli/src/host-readiness.ts": "maps a 403 to its own tailnet diagnosis and fix",
    "packages/cli/src/commands/terminal.ts": "a refused open has no opened list, so human output prints the whole body (what_to_do included)",
    "packages/cli/src/mcp-server.ts": "a refused call returns the whole body to the agent as the tool result; no human stderr",
    "packages/tui/src/hydrate.ts": "uses the TUI client; its loss of the daemon hint is recorded at that client",
    "packages/tui/src/main.ts": "uses the TUI client; its loss of the daemon hint is recorded at that client",
    "packages/tui/src/startup.ts": "uses the TUI client; its loss of the daemon hint is recorded at that client",
    "packages/tui/src/terminals/terminal-model.ts": "records errors from the TUI client; its hint loss is recorded at that client",
    "packages/cli/src/commands/queue.ts": "queue resolve (mission-control action) prints the whole body (printResult), what_to_do included",
    "packages/cli/src/commands/rig-mode.ts": "set and remove print the whole body (what_to_do included); since workspaces-06u5 no token hint",
    "packages/cli/src/commands/restore-packet.ts": "a refused fetch throws with the whole body in its message (what_to_do included)",
    "packages/cli/src/commands/project.ts": "printResult renders the entire response body in both human and JSON modes",
    "packages/cli/src/commands/view.ts": "printResult renders the entire response body in both human and JSON modes",
    "packages/cli/src/commands/watchdog.ts": "printResult renders the entire response body in both human and JSON modes",
    "packages/cli/src/commands/workspace.ts": "failed daemon requests print the entire response body",
    "packages/cli/src/commands/export.ts": "getText returns the raw body and the error path prints it",
    "packages/cli/src/commands/workflow.ts": "outside_tailnet is an unrecognised rejection and falls back to printing the full body",
    "packages/cli/src/lib/bundle-source.ts": "returns the daemon response body to the caller; the local health check is not an /api route",
    "packages/cli/src/commands/slack.ts": "daemon enable and disable failures include the full response body in the error",
    "packages/cli/src/commands/config.ts": "daemon lifecycle check probes healthz for a boot-only configuration warning",
    "packages/cli/src/commands/destroy.ts": "daemon lifecycle and listener checks probe healthz while assessing local state",
    "packages/cli/src/commands/mcp.ts": "starts the MCP server, whose daemon response handling is classified separately",
    "packages/cli/src/commands/preflight.ts": "daemon lifecycle health check feeds preflight readiness",
    "packages/cli/src/commands/ui.ts": "checks daemon health and probes the UI root before opening it",
    "packages/cli/src/commands/tui.ts": "delegates to front-door and shared-tui, whose existing hint losses are recorded separately",
    "packages/cli/src/index.ts": "registers and dispatches commands; their response handling is classified separately",
    "packages/cli/src/adapters/edg-http-reporter.ts": "best-effort EDG report to /api/graphs/record; non-2xx throws to EdgRunner, which logs a one-line warning without altering the local run outcome or exit code",
  };
  // Verified losses (partial), one example per file. Follow-up workspaces-t0hf
  // audits the remaining existing call sites and fixes the losses.
  const HINT_LOSS: Record<string, string> = {
    "packages/cli/src/commands/startup-proof.ts:submitStartupProof:fetch#stored": "packages/cli/src/commands/startup-proof.ts",
    "packages/tui/src/page-read.ts:fetch:fetch#stored": "packages/tui/src/page-read.ts",
    "packages/cli/src/commands/add.ts:addMemberCommand:post": "packages/cli/src/commands/add.ts",
    "packages/cli/src/commands/agent-image.ts:resolveImage:get": "packages/cli/src/commands/agent-image.ts",
    "packages/cli/src/commands/agent.ts:agentCommand:postText": "packages/cli/src/commands/agent.ts",
    "packages/cli/src/commands/archive.ts:archiveCommand:post": "packages/cli/src/commands/archive.ts",
    "packages/cli/src/commands/bootstrap.ts:bootstrapCommand:post": "packages/cli/src/commands/bootstrap.ts",
    "packages/cli/src/commands/bundle.ts:bundleCommand:importGitHubBundle": "packages/cli/src/commands/bundle.ts",
    "packages/cli/src/commands/compact-plan.ts:compactPlanCommand:get": "packages/cli/src/commands/compact-plan.ts",
    "packages/cli/src/commands/context.ts:resolvePack:get": "packages/cli/src/commands/context.ts",
    "packages/cli/src/commands/create.ts:createCommand:postText": "packages/cli/src/commands/create.ts",
    "packages/cli/src/commands/db.ts:dbCommand:get": "packages/cli/src/commands/db.ts",
    "packages/cli/src/commands/doctor.ts:doctorCommand:fetch": "packages/cli/src/commands/doctor.ts",
    "packages/cli/src/commands/down.ts:downCommand:post": "packages/cli/src/commands/down.ts",
    "packages/cli/src/commands/edge.ts:edgeCommand:post": "packages/cli/src/commands/edge.ts",
    "packages/cli/src/commands/env.ts:envCommand:get": "packages/cli/src/commands/env.ts",
    "packages/cli/src/commands/expand.ts:expandCommand:post": "packages/cli/src/commands/expand.ts",
    "packages/cli/src/commands/fork.ts:forkCommand:post": "packages/cli/src/commands/fork.ts",
    "packages/cli/src/commands/gateway.ts:daemonHumanReadiness:get": "packages/cli/src/commands/gateway.ts",
    "packages/cli/src/commands/grow.ts:growCommand:get": "packages/cli/src/commands/grow.ts",
    "packages/cli/src/commands/health.ts:readSelfSeatId:get": "packages/cli/src/commands/health.ts",
    "packages/cli/src/commands/import.ts:importCommand:postText": "packages/cli/src/commands/import.ts",
    "packages/cli/src/commands/ask.ts:askCommand:post": "packages/cli/src/commands/ask.ts",
    "packages/cli/src/commands/chatroom.ts:chatroomCommand:post": "packages/cli/src/commands/chatroom.ts",
    "packages/cli/src/commands/launch.ts:launchCommand:postLaunch": "packages/cli/src/commands/launch.ts",
    "packages/cli/src/commands/package.ts:packageCommand:post": "packages/cli/src/commands/package.ts",
    "packages/cli/src/commands/parked.ts:parkedCommand:get": "packages/cli/src/commands/parked.ts",
    "packages/cli/src/commands/plugin.ts:pluginCommand:get": "packages/cli/src/commands/plugin.ts",
    "packages/cli/src/commands/project-worker.ts:prepareWorker:get": "packages/cli/src/commands/project-worker.ts",
    "packages/cli/src/commands/proof.ts:proofCommand:get": "packages/cli/src/commands/proof.ts",
    "packages/cli/src/commands/provider.ts:providerCommand:get": "packages/cli/src/commands/provider.ts",
    "packages/cli/src/commands/ps.ts:psCommand:get": "packages/cli/src/commands/ps.ts",
    "packages/cli/src/commands/release.ts:releaseCommand:post": "packages/cli/src/commands/release.ts",
    "packages/cli/src/commands/remove.ts:removeCommand:delete": "packages/cli/src/commands/remove.ts",
    "packages/cli/src/commands/requirements.ts:requirementsCommand:post": "packages/cli/src/commands/requirements.ts",
    "packages/cli/src/commands/restore-check.ts:restoreCheckCommand:get": "packages/cli/src/commands/restore-check.ts",
    "packages/cli/src/commands/restore.ts:restoreCommand:post": "packages/cli/src/commands/restore.ts",
    "packages/cli/src/commands/rig.ts:rigCommand:get": "packages/cli/src/commands/rig.ts",
    "packages/cli/src/commands/scope.ts:buildApproveCommand:post": "packages/cli/src/commands/scope.ts",
    "packages/cli/src/commands/shrink.ts:shrinkCommand:delete": "packages/cli/src/commands/shrink.ts",
    "packages/cli/src/commands/skill.ts:skillCommand:get": "packages/cli/src/commands/skill.ts",
    "packages/cli/src/commands/snapshot.ts:snapshotCommand:post": "packages/cli/src/commands/snapshot.ts",
    "packages/cli/src/commands/specs.ts:specsCommand:get": "packages/cli/src/commands/specs.ts",
    "packages/cli/src/commands/spec-source.ts:specSourceCommand:get": "packages/cli/src/commands/spec-source.ts",
    "packages/cli/src/commands/seat.ts:seatCommand:get": "packages/cli/src/commands/seat.ts",
    // workspaces-pna8: the guarded Enter moved from classifyDeliveryEffect into the local PaneEffectTransport adapter.
    "packages/cli/src/commands/send.ts:submitStaged:post": "packages/cli/src/commands/send.ts",
    "packages/cli/src/commands/start.ts:startCommand:get": "packages/cli/src/commands/start.ts",
    "packages/cli/src/commands/status.ts:statusCommand:get": "packages/cli/src/commands/status.ts",
    "packages/cli/src/commands/stream.ts:streamCommand:get": "packages/cli/src/commands/stream.ts",
    "packages/cli/src/commands/telemetry.ts:read:get": "packages/cli/src/commands/telemetry.ts",
    "packages/cli/src/commands/topology-default-agent.ts:resolveDefaultAgentRef:get": "packages/cli/src/commands/topology-default-agent.ts",
    "packages/cli/src/commands/unarchive.ts:unarchiveCommand:post": "packages/cli/src/commands/unarchive.ts",
    "packages/cli/src/commands/up.ts:upCommand:importGitHubBundle": "packages/cli/src/commands/up.ts",
    "packages/cli/src/commands/usage.ts:usageCommand:get": "packages/cli/src/commands/usage.ts",
    "packages/cli/src/commands/walk.ts:resolveProfilePieces:get": "packages/cli/src/commands/walk.ts",
    "packages/cli/src/commands/whoami.ts:whoamiCommand:get": "packages/cli/src/commands/whoami.ts",
    "packages/cli/src/context-resolve.ts:resolveContextRef:get": "packages/cli/src/context-resolve.ts",
    "packages/cli/src/daemon-lifecycle.ts:waitForKernelReady:homeFetch": "packages/cli/src/daemon-lifecycle.ts",
    "packages/cli/src/front-door.ts:probeFrontDoor:get": "packages/cli/src/front-door.ts",
    "packages/cli/src/fresh-seat-accept.ts:launchAcceptedFreshSeats:post": "packages/cli/src/fresh-seat-accept.ts",
    "packages/cli/src/remote-host-ops.ts:resolveRemoteRigId:runRemoteHttpOp": "packages/cli/src/remote-host-ops.ts",
    "packages/cli/src/rig-folder.ts:inferRigFromFolder:get": "packages/cli/src/rig-folder.ts",
    "packages/cli/src/rig-handle.ts:fetchAdviceRigs:get": "packages/cli/src/rig-handle.ts",
    "packages/cli/src/shared-tui.ts:sharedTuiTarget:get": "packages/cli/src/shared-tui.ts",
    "packages/cli/src/worktree-seat-inventory.ts:<module>:get": "packages/cli/src/worktree-seat-inventory.ts",
    "packages/tui/src/daemon-client.ts:ps:get": "packages/tui/src/daemon-client.ts",
  };
  function unclassified(reached: string[], hasHint: (file: string) => boolean): string[] {
    const lossFiles = new Set(Object.values(HINT_LOSS));
    return reached.filter((file) => !(file in EXEMPT) && !lossFiles.has(file) && !hasHint(file));
  }
  function baselineDrift(sites: Map<string, number>, baseline: Record<string, number>): string[] {
    const added = [...sites].filter(([key, count]) => count > (baseline[key] ?? 0))
      .map(([key, count]) => `${key}: ${String(baseline[key] ?? 0)} -> ${String(count)}`);
    const lowered = Object.entries(baseline).filter(([key, count]) => (sites.get(key) ?? 0) < count)
      .map(([key, count]) => `${key}: ${String(count)} -> ${String(sites.get(key) ?? 0)} (lower baseline)`);
    return [...added, ...lowered];
  }
  it("rejects new callers and requires a lowered baseline when sites disappear", () => {
    const debt = "packages/cli/src/commands/snapshot.ts";
    const novel = "packages/cli/src/commands/new-caller.ts";
    expect(unclassified([debt, novel], () => false)).toEqual([novel]);
    expect(unclassified([novel], () => true)).toEqual([]);
    expect(baselineDrift(new Map([["file:fn:get", 2], ["file:other:post", 1]]), { "file:fn:get": 1 }))
      .toEqual(["file:fn:get: 1 -> 2", "file:other:post: 0 -> 1"]);
    expect(baselineDrift(new Map([["file:fn:get", 1]]), { "file:fn:get": 2, "file:gone:post": 1 }))
      .toEqual(["file:fn:get: 2 -> 1 (lower baseline)", "file:gone:post: 1 -> 0 (lower baseline)"]);
  });
  // workspaces-ikmp6: daemonCalls(root) builds a full-tree TypeScript AST census (~3.7-3.9 s clean;
  // spiked 3.55x to 13,085 ms in g86 at load 93.74 and 10,338 ms in g83 at load 40.46 against CLI's 20 s default).
  // Size the full-tree census rows with censusTimeout(4_000) (= 40 s, workspaces-8or4 10x clean CPU rule).
  const FULL_TREE_CENSUS_MS = censusTimeout(4_000);
  it("counts each stored TUI daemon fetch callback invocation", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const sites = daemonCalls(root).sites;
    const file = "packages/tui/src/daemon-client.ts";
    const names = ["openFleetEvents", "get", "post", "configBrowser", "readFile", "providerStatus", "usageAcrossHosts", "usageCost", "graphsSummary", "startupRequest", "transport"];
    const actual = names.map((name) => [name, sites.get(`${file}:${name}:fetch#stored`) ?? 0]);
    console.log(`owfo stored TUI fetch census: ${String(actual.reduce((sum, [, count]) => sum + Number(count), 0))} / ${String(names.length)} invocation sites`);
    expect(actual).toEqual(names.map((name) => [name, 1]));
  }, FULL_TREE_CENSUS_MS);
  it("counts a stored daemon callback with an absolute daemon URL", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const file = "packages/tui/src/daemon-client.ts";
    const source = fs.readFileSync(path.join(root, file), "utf8");
    const original = "this.fetchImpl(`${this.baseUrl}/api/startup${route}`,";
    expect(source.split(original)).toHaveLength(2);
    const text = source.replace(original, 'this.fetchImpl("http://127.0.0.1:7433/api/startup",');
    const found = daemonCalls(root, undefined, { file, text }).sites.get(`${file}:startupRequest:fetch#stored`) ?? 0;
    console.log(`owfo absolute daemon URL census: ${String(found)} / 1 invocation`);
    expect(found).toBe(1);
  }, FULL_TREE_CENSUS_MS);
  it("counts stored daemon callbacks in fields, variables and closures, but not unrelated fetches", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const fixture = "packages/cli/test/fixtures/refusal-hint-stored-fetch.ts";
    const sites = daemonCalls(root, fixture, undefined, { knownNonDaemonOrigins: new Set(["https://example.invalid"]) }).sites;
    const expected = ["field", "variable", "saved", "absoluteLiteral"];
    const counts = expected.map((name) => [name, sites.get(`${fixture}:${name}:fetch#stored`) ?? 0]);
    const boundary = ["variableRoute", "routeHelper", "bridge", "inferred", "boundDaemon", "moduleDaemon", "tuiModuleDaemon"].map((name) => sites.get(`${fixture}:${name}:fetch#stored`) ?? 0);
    boundary.push(sites.get("packages/cli/test/fixtures/refusal-hint-stored-fetch-helper.ts:wrap:fetch#stored") ?? 0);
    const unrelated = ["unrelated", "factory", "unrelatedApi", "externalTemplate"].map((name) => sites.get(`${fixture}:${name}:fetch#stored`) ?? 0);
    console.log(`owfo synthetic callback census: ${String(counts.reduce((sum, [, count]) => sum + Number(count), 0))} / ${String(expected.length)} direct; ${String(boundary.reduce((sum, count) => sum + count, 0))} / ${String(boundary.length)} route and boundary; ${String(unrelated.reduce((sum, count) => sum + count, 0))} / ${String(unrelated.length)} unrelated or factory`);
    expect(counts).toEqual(expected.map((name) => [name, 1]));
    expect(boundary).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
    expect(unrelated).toEqual([0, 0, 0, 0]);
    const defaultSites = daemonCalls(root, fixture).sites;
    expect(defaultSites.get(`${fixture}:unrelatedApi:fetch#stored`) ?? 0).toBe(1);
  });
  it("fails closed on unallowlisted absolute /api URLs and excludes only allowlisted non-daemon origins", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const fixture = "packages/cli/test/fixtures/refusal-hint-stored-fetch.ts";
    const sites = daemonCalls(root, fixture).sites;
    const mustCount = [
      "absoluteLiteral",
      "cw6kLocalhost",
      "cw6kIpv6Loopback",
      "cw6kTailnetIp",
      "cw6kMagicDns",
      "cw6kUnlistedThirdParty",
      "cw6kSchemeMismatch",
      "cw6kPortMismatch",
      "cw6kPrefixHostBypass",
      "cw6kSubdomainBypass",
      "cw6kUserinfoBypass",
      "cw6kDotSegmentTraversal",
      "cw6kBareApiQuery",
      "cw6kDynamicSuffixTemplate",
      "cw6kDynamicSuffixConcat",
      "cw6kDynamicHostTemplate",
      "cw6kNewUrlDirect",
      "cw6kNewUrlToString",
      "cw6kNewUrlHref",
      "cw6kNewUrlTwoArg",
      "cw6kNewUrlAbsoluteOverridesAllowlistedBase",
      "cw6kNewRequest",
      "cw6kInjectedDirectInner",
      "cw6kInjectedTemplatedInner",
      "cw6kMutableLetAllowlistedBase",
      "cw6kMalformedSchemeApi",
      "cw6kProtocolRelativeApi",
      "cw6kNewUrlTwoArgTemplate",
      "cw6kNewUrlTwoArgConcat",
      "cw6kNewUrlTwoArgAbsoluteDynamicOverridesAllowlistedBase",
      "cw6kNewRequestNewUrlTwoArgTemplate",
      "cw6kNewUrlTwoArgOpaqueDynamicFirstLiteralBase",
      "cw6kConcatOriginTemplateSuffix",
      "cw6kConcatDaemonUrlTemplateSuffix",
      "cw6kConcatHttpHostEntryTemplateSuffix",
    ];
    const mustExclude = [
      "cw6kAllowlistedInline",
      "cw6kAllowlistedConst",
      "cw6kAllowlistedTemplate",
      "cw6kAllowlistedNewUrl",
      "cw6kAllowlistedNewRequest",
      "cw6kAllowlistedCanonicalOrigin",
      "cw6kAllowlistedNewUrlTwoArgTemplate",
      "cw6kAllowlistedNewUrlTwoArgOpaqueDynamicFirst",
      "cw6kAllowlistedBareOriginConcatDynamic",
      "cw6kAllowlistedBareOriginConcatTemplate",
      "unrelated",
      "cw6kNonApiLoopback",
      "cw6kHealthzLoopback",
      "cw6kApiDocsLoopback",
      "externalTemplate",
      "externalConcat",
    ];
    const counted = mustCount.map((name) => [name, sites.get(`${fixture}:${name}:fetch#stored`) ?? 0]);
    const excluded = mustExclude.map((name) => [name, sites.get(`${fixture}:${name}:fetch#stored`) ?? 0]);
    const countedTotal = counted.reduce((sum, [, c]) => sum + Number(c), 0);
    const excludedTotal = excluded.filter(([, c]) => c === 0).length;
    console.log(`cw6k origin-provenance census: ${String(countedTotal)} / ${String(mustCount.length)} fail-closed counted; ${String(excludedTotal)} / ${String(mustExclude.length)} allowlisted/non-api excluded`);
    expect(counted).toEqual(mustCount.map((name) => [name, 1]));
    expect(excluded).toEqual(mustExclude.map((name) => [name, 0]));
  });
  it("traces all configured daemon-host URL producers and enforces stale-free non-daemon origin allowlist", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const fixture = "packages/cli/test/fixtures/refusal-hint-stored-fetch.ts";
    const sites = daemonCalls(root, fixture).sites;
    const producers = [
      "cw6kResolveHomeDaemonUrl",
      "cw6kResolveHomeDaemonConfigured",
      "cw6kOwnDaemonEndpoint",
      "cw6kLocalDaemonUrl",
      "cw6kHomeDaemonClientUrl",
      "cw6kResolveExplicitDaemonUrl",
      "cw6kResolveStartupProofEndpoint",
      "cw6kHttpHostEntryParam",
      "cw6kResolveHostEntry",
      "cw6kValidateHostRegistryEntry",
      "cw6kReadOpenRigEnvUrl",
      "cw6kProcessEnvOpenRigUrl",
      "cw6kProcessEnvRiggedUrl",
    ];
    const actual = producers.map((name) => [name, sites.get(`${fixture}:${name}:fetch#stored`) ?? 0]);
    console.log(`cw6k configured-host producer census: ${String(actual.reduce((sum, [, c]) => sum + Number(c), 0))} / ${String(producers.length)} producers`);
    expect(actual).toEqual(producers.map((name) => [name, 1]));
    expect(sites.get(`${fixture}:cw6kSshHostEntryExcluded:fetch#stored`) ?? 0).toBe(0);
    expect(sites.get(`${fixture}:externalTemplate:fetch#stored`) ?? 0).toBe(0);
    expect(sites.get(`${fixture}:externalConcat:fetch#stored`) ?? 0).toBe(0);
    const live = daemonCalls(root);
    expect(live.matchedNonDaemonOrigins).toEqual(new Set(["https://openrouter.ai"]));
  });
  it("counts a destructured injected fetch saved for a daemon request", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const fixture = "packages/cli/test/fixtures/refusal-hint-stored-fetch.ts";
    const sites = daemonCalls(root, fixture).sites;
    const count = sites.get(`${fixture}:reviewDestructured:fetch#stored`) ?? 0;
    console.log(`owfo destructured injected callback census: ${String(count)} / 1 site`);
    expect(count).toBe(1);
    expect(sites.get(`${fixture}:reviewRenamed:fetch#stored`)).toBe(1);
    expect(sites.get(`${fixture}:unrelatedDestructured:fetch#stored`) ?? 0).toBe(0);
    expect(sites.get(`${fixture}:foreignReceiver:fetch#stored`) ?? 0).toBe(0);
  });
  it("counts the doctor host-readiness injected callback invocation", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const count = daemonCalls(root).sites.get("packages/cli/src/host-readiness.ts:fetchDaemonHostRows:fetch#stored") ?? 0;
    console.log(`owfo host-readiness callback census: ${String(count)} / 1 site`);
    expect(count).toBe(1);
  });
  it("counts an injected fetch saved from a tuple binding", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const file = "packages/cli/test/fixtures/refusal-hint-stored-fetch.ts";
    const text = fs.readFileSync(path.join(root, file), "utf8") + `\nexport function reviewTuple([injected]: [typeof fetch]) { const saved = injected; return saved("/api/tuple-probe"); }\n`;
    const count = daemonCalls(root, file, { file, text }).sites.get(`${file}:reviewTuple:fetch#stored`) ?? 0;
    console.log(`owfo tuple callback census: ${String(count)} / 1`);
    expect(count).toBe(1);
  });
  it("excludes an allowlisted external URL reached through an injected home callback and fails closed when unallowlisted", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const file = "packages/cli/test/fixtures/refusal-hint-stored-fetch.ts";
    const text = fs.readFileSync(path.join(root, file), "utf8") + `\nfunction reviewExternal(fn: typeof fetch) { return fn("https://example.invalid/api/external"); }\nexport function reviewCaller(client: DaemonClient) { return reviewExternal(client.homeFetch()); }\n`;
    const allowlisted = daemonCalls(root, file, { file, text }, { knownNonDaemonOrigins: new Set(["https://example.invalid"]) }).sites.get(`${file}:reviewExternal:fetch#stored`) ?? 0;
    const unallowlisted = daemonCalls(root, file, { file, text }).sites.get(`${file}:reviewExternal:fetch#stored`) ?? 0;
    console.log(`owfo injected external callback census: ${String(allowlisted)} / 1 allowlisted; ${String(unallowlisted)} / 1 unallowlisted`);
    expect(allowlisted).toBe(0);
    expect(unallowlisted).toBe(1);
  });
  it("counts an injected fetch saved from an array initializer", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const file = "packages/cli/test/fixtures/refusal-hint-stored-fetch.ts";
    const text = fs.readFileSync(path.join(root, file), "utf8") + `\nexport function reviewArray(injected: typeof fetch) { const [saved] = [injected]; return saved("/api/array-probe"); }\n`;
    const count = daemonCalls(root, file, { file, text }).sites.get(`${file}:reviewArray:fetch#stored`) ?? 0;
    console.log(`owfo array callback census: ${String(count)} / 1`);
    expect(count).toBe(1);
  });
  it("counts a callback destructured from an injected fetch array", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const file = "packages/cli/test/fixtures/refusal-hint-stored-fetch.ts";
    const text = fs.readFileSync(path.join(root, file), "utf8") + `\nexport function reviewArrayParameter(injected: (typeof fetch)[]) { const [saved] = injected; return saved("/api/array-parameter"); }\n`;
    const count = daemonCalls(root, file, { file, text }).sites.get(`${file}:reviewArrayParameter:fetch#stored`) ?? 0;
    console.log(`owfo injected fetch array census: ${String(count)} / 1`);
    expect(count).toBe(1);
  });
  it("excludes a templated allowlisted external base while counting unallowlisted and paired daemon bases", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const file = "packages/cli/test/fixtures/refusal-hint-stored-fetch.ts";
    const text = fs.readFileSync(path.join(root, file), "utf8") + `\nimport { DaemonClient as ReviewDaemonClient } from "../../src/client.js";\nfunction reviewTemplated(fn: typeof fetch, base: string) { return fn(\`\${base}/api/review\`); }\nexport function reviewExternalTemplate(client: ReviewDaemonClient) { return reviewTemplated(client.homeFetch(), "https://example.invalid"); }\nfunction reviewPairedRoute(fn: typeof fetch, base: string) { return fn(\`\${base}/api/review\`); }\nexport function reviewPaired(base: string) { const client = new ReviewDaemonClient(base); return reviewPairedRoute(client.homeFetch(), base); }\n`;
    const allowlisted = daemonCalls(root, file, { file, text }, { knownNonDaemonOrigins: new Set(["https://example.invalid"]) }).sites;
    expect(allowlisted.get(`${file}:reviewTemplated:fetch#stored`) ?? 0).toBe(0);
    expect(allowlisted.get(`${file}:reviewPairedRoute:fetch#stored`) ?? 0).toBe(1);
    const unallowlisted = daemonCalls(root, file, { file, text }).sites;
    expect(unallowlisted.get(`${file}:reviewTemplated:fetch#stored`) ?? 0).toBe(1);
    expect(unallowlisted.get(`${file}:reviewPairedRoute:fetch#stored`) ?? 0).toBe(1);
  });
  it("includes project commands that call the daemon on an otherwise unguarded route", () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const calls = daemonCalls(root);
    expect(calls.files.has("packages/cli/src/commands/project.ts")).toBe(true);
    expect(calls.files.has("packages/cli/src/front-door.ts")).toBe(true);
    expect(calls.files.has("packages/cli/src/fresh-seat-accept.ts")).toBe(true);
    expect(calls.files.has("packages/cli/src/shared-tui.ts")).toBe(true);
    expect(calls.files.has("packages/cli/src/commands/mcp.ts")).toBe(true);
    expect(calls.files.has("packages/cli/src/commands/export.ts")).toBe(true);
    expect(calls.files.has("packages/cli/src/commands/agent.ts")).toBe(true);
    expect(calls.sites.get("packages/cli/src/commands/doctor.ts:doctorCommand:fetch") ?? 0).toBeGreaterThan(0);
    expect(calls.sites.get("packages/tui/src/daemon-client.ts:cliHomeTokenTransport:homeFetch")).toBe(1);
  });
  it("classifies every reached file and refuses increases in call-site counts", () => {
    const printed = vi.spyOn(console, "log");
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const files = execFileSync("git", ["-c", "core.hooksPath=/dev/null", "ls-files", "--", "packages/cli/src", "packages/tui/src"], { cwd: root, encoding: "utf8" })
      .split("\n").filter((f) => /\.(ts|tsx)$/.test(f));
    const text = (f: string) => fs.readFileSync(path.join(root, f), "utf8");
    const calls = daemonCalls(root);
    const reached = files.filter((f) => calls.files.has(f) || SENDS_TOKEN.test(text(f)) || CALLS_GUARDED.test(text(f)));
    const adopted = reached.filter((f) => !(f in EXEMPT));
    const unprinted = unclassified(reached, (f) => /\bprintRefusalHint\(/.test(text(f)));
    const staleExempt = Object.keys(EXEMPT).filter((f) => !reached.includes(f));
    const staleNonDaemonOrigins = Object.keys(KNOWN_NON_DAEMON_API_ORIGINS).filter((origin) => !calls.matchedNonDaemonOrigins.has(origin));
    // This only-falls baseline inventories existing call sites not yet classified.
    const existingUnclassifiedSites = JSON.parse(fs.readFileSync(path.join(root, "packages/cli/test/fixtures/refusal-hint-sites.json"), "utf8")) as Record<string, number>;
    const added = baselineDrift(calls.sites, existingUnclassifiedSites);
    const baselineCount = Object.values(existingUnclassifiedSites).reduce((sum, count) => sum + count, 0);
    const lossFiles = reached.filter((f) => Object.values(HINT_LOSS).includes(f)).length;
    console.log(`yvkm census: ${String(files.length)} CLI/TUI source files, ${String(reached.length)} reached; ${String(reached.length - adopted.length)} exempt`);
    console.log(`existing call sites not yet classified: ${String(baselineCount)}; verified losses (partial): ${String(lossFiles)} files`);
    for (const [site, file] of Object.entries(HINT_LOSS)) if (reached.includes(file)) console.log(`verified loss (partial): ${site}`);
    expect(files.length).toBeGreaterThan(100);
    expect(reached.length).toBeGreaterThan(Object.keys(EXEMPT).length);
    expect(staleExempt).toEqual([]);
    expect(staleNonDaemonOrigins).toEqual([]);
    expect(unprinted).toEqual([]);
    expect(added).toEqual([]);
    expect(Object.keys(HINT_LOSS).filter((key) => !calls.sites.has(key))).toEqual([]);
    expect(printed).toHaveBeenCalledWith(`yvkm census: ${String(files.length)} CLI/TUI source files, ${String(reached.length)} reached; ${String(reached.length - adopted.length)} exempt`);
    expect(printed).toHaveBeenCalledWith(`existing call sites not yet classified: ${String(baselineCount)}; verified losses (partial): ${String(lossFiles)} files`);
  }, FULL_TREE_CENSUS_MS);
});
