import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

const CLASSIFIER_EXPORTS = new Set([
  "classifyDaemonResponse",
  "daemonResponseExitCode",
  "isDaemonResponseError",
  "isDaemonResponseOk",
  "isDaemonServerError",
  "isGuidedRedirect",
  "isNonSuccessStatus",
  "reportGuidedRedirect",
]);

const INEQUALITY_OPERATORS: Set<ts.SyntaxKind> = new Set([
  ts.SyntaxKind.GreaterThanEqualsToken,
  ts.SyntaxKind.LessThanToken,
  ts.SyntaxKind.LessThanEqualsToken,
  ts.SyntaxKind.GreaterThanToken,
]);

interface CensusViolation {
  file: string;
  line: number;
  kind: "raw-status-range" | "unclassified-daemon-client";
  detail: string;
}

function isDaemonResponseType(checker: ts.TypeChecker, t: ts.Type): boolean {
  const s = checker.typeToString(t);
  if (s.startsWith("DaemonResponse<")) return true;
  if (t.isUnion()) return t.types.some((member) => isDaemonResponseType(checker, member));
  const statusProp = t.getProperty("status");
  const dataProp = t.getProperty("data");
  if (statusProp && dataProp) {
    const decl = statusProp.valueDeclaration ?? statusProp.declarations?.[0];
    if (decl) {
      const st = checker.getTypeOfSymbolAtLocation(statusProp, decl);
      const ss = checker.typeToString(st);
      if (ss === "number" || ss === "number | undefined") return true;
    }
  }
  return false;
}

function scanCommandAdapters(overlay?: { file: string; text: string }): {
  commandFiles: number;
  daemonCallingFiles: number;
  violations: CensusViolation[];
} {
  const cfgPath = path.join(REPO_ROOT, "packages/cli/tsconfig.json");
  const cfg = ts.readConfigFile(cfgPath, (f) => ts.sys.readFile(f));
  if (cfg.error) throw new Error(ts.flattenDiagnosticMessageText(cfg.error.messageText, "\n"));
  const parsed = ts.parseJsonConfigFileContent(cfg.config, ts.sys, path.dirname(cfgPath));
  if (parsed.errors.length > 0) {
    throw new Error(parsed.errors.map((e) => ts.flattenDiagnosticMessageText(e.messageText, "\n")).join("\n"));
  }
  const host = ts.createCompilerHost(parsed.options);
  const readFile = host.readFile.bind(host);
  host.readFile = (file) => (
    overlay && path.resolve(file) === path.resolve(REPO_ROOT, overlay.file) ? overlay.text : readFile(file)
  );
  const program = ts.createProgram(parsed.fileNames, parsed.options, host);
  const checker = program.getTypeChecker();

  let commandFiles = 0;
  let daemonCallingFiles = 0;
  const violations: CensusViolation[] = [];

  for (const sf of program.getSourceFiles()) {
    const rel = path.relative(REPO_ROOT, sf.fileName).split(path.sep).join("/");
    if (!rel.startsWith("packages/cli/src/commands/")) continue;
    commandFiles++;

    const state = { callsDaemonClient: false, usesSharedClassifier: false };
    const rawRangeHits: CensusViolation[] = [];

    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
        if (node.moduleSpecifier.text.endsWith("/daemon-refusal.js") && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
          for (const el of node.importClause.namedBindings.elements) {
            const importedName = el.propertyName?.text ?? el.name.text;
            if (CLASSIFIER_EXPORTS.has(importedName)) state.usesSharedClassifier = true;
          }
        }
      }
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        if (/^(get|post|put|delete|getText|postText|postExpectText)$/.test(method)) {
          const recvType = checker.typeToString(checker.getTypeAtLocation(node.expression.expression));
          if (recvType.includes("DaemonClient") || recvType.includes("Pick<DaemonClient")) {
            state.callsDaemonClient = true;
          }
        }
      }
      if (ts.isBinaryExpression(node) && INEQUALITY_OPERATORS.has(node.operatorToken.kind)) {
        const checkSide = (side: ts.Expression, other: ts.Expression): void => {
          let isHttpStatus = false;
          if (ts.isPropertyAccessExpression(side) && side.name.text === "status") {
            const objType = checker.getTypeAtLocation(side.expression);
            if (isDaemonResponseType(checker, objType) || checker.typeToString(objType) === "Response") {
              isHttpStatus = true;
            }
          } else if (ts.isIdentifier(side) && side.text === "status") {
            const st = checker.getTypeAtLocation(side);
            if (checker.typeToString(st) === "number" && ts.isNumericLiteral(other)) {
              const value = Number(other.text);
              if (value >= 200 && value < 600) isHttpStatus = true;
            }
          }
          if (isHttpStatus) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            rawRangeHits.push({
              file: rel,
              line: line + 1,
              kind: "raw-status-range",
              detail: node.getText(sf),
            });
          }
        };
        checkSide(node.left, node.right);
        checkSide(node.right, node.left);
      }
      ts.forEachChild(node, visit);
    };

    visit(sf);
    if (state.callsDaemonClient) daemonCallingFiles++;
    violations.push(...rawRangeHits);
    if (state.callsDaemonClient && !state.usesSharedClassifier) {
      violations.push({
        file: rel,
        line: 1,
        kind: "unclassified-daemon-client",
        detail: "calls DaemonClient HTTP method without importing shared classifier from daemon-refusal.js",
      });
    }
  }

  return { commandFiles, daemonCallingFiles, violations };
}

describe("workspaces-g2ss.1: CLI command adapter response-classifier census", () => {
  it("forbids raw HTTP status range branches and requires the shared response classifier across all CLI command adapters", () => {
    const result = scanCommandAdapters();
    expect(result.commandFiles).toBeGreaterThanOrEqual(90);
    expect(result.daemonCallingFiles).toBeGreaterThanOrEqual(70);
    expect(result.violations).toEqual([]);
  }, 30_000);

  it("self-test: catches a synthetic raw status >= 400 branch injected into a command adapter", () => {
    const file = "packages/cli/src/commands/export.ts";
    const result = scanCommandAdapters({
      file,
      text: `import type { DaemonClient } from "../client.js";
export async function probe(client: DaemonClient) {
  const res = await client.get<unknown>("/api/probe");
  if (res.status >= 400) return false;
  return true;
}
`,
    });
    expect(result.violations.some((v) => v.file === file && v.kind === "raw-status-range" && v.detail === "res.status >= 400")).toBe(true);
    expect(result.violations.some((v) => v.file === file && v.kind === "unclassified-daemon-client")).toBe(true);
  }, 30_000);
});
