// workspaces-vf4pb.2, review-282c (Jim: "Real JS parser"): the CodexExecScriptAnalyzer adapter over TypeScript's own parser.
// A Codex exec cell runs as the body of an async function (top-level await and return are valid), so it is parsed that way as
// JavaScript. Any syntax diagnostic means the cell does not parse; otherwise the syntax tree is walked for real calls.
// workspaces-3ap17: a summary parses thousands of cells, so a cell is parsed once and nothing is emitted from it. The syntax check is
// the program's own, as ts.transpileModule asks it; its emit was most of the time, and threw on some cells that do not parse.
import ts from "typescript";
import type { CodexExecScriptAnalyzer, CodexExecScriptFacts } from "../domain/code-mode-exec/ports.js";

const CELL_FILE_NAME = "codex-exec-cell.js";

function isMemberOfIdentifier(callee: ts.Expression, name: string): boolean {
  return (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))
    && ts.isIdentifier(callee.expression)
    && callee.expression.text === name;
}

/** The member name of `x.name` or `x["name"]` (string literal), or null for any other callee shape. */
function memberName(callee: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | null {
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text;
  return ts.isStringLiteralLike(callee.argumentExpression) ? callee.argumentExpression.text : null;
}

/** Promise.all / Promise.allSettled, in dot or string-literal element form (review-282d N1). */
function isPromiseBatch(callee: ts.Expression): boolean {
  if (!(ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee))) return false;
  if (!ts.isIdentifier(callee.expression) || callee.expression.text !== "Promise") return false;
  const name = memberName(callee);
  return name === "all" || name === "allSettled";
}

const CELL_OPTIONS: ts.CompilerOptions = { allowJs: true, target: ts.ScriptTarget.ES2022, noLib: true, noResolve: true };

/** A compiler host holding one cell and nothing else: no file is read or written. */
function cellHost(text: string): ts.CompilerHost {
  return {
    getSourceFile: (fileName, languageVersion) => fileName === CELL_FILE_NAME ? ts.createSourceFile(fileName, text, languageVersion) : undefined,
    fileExists: (fileName) => fileName === CELL_FILE_NAME,
    readFile: () => undefined,
    writeFile: () => undefined,
    getDefaultLibFileName: () => "lib.d.ts",
    getCurrentDirectory: () => "",
    getCanonicalFileName: (fileName) => fileName,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => "\n",
  };
}

export class TypeScriptCodexExecScriptAnalyzer implements CodexExecScriptAnalyzer {
  analyze(script: string): CodexExecScriptFacts | null {
    const text = `(async () => {\n${script}\n})();\n`;
    const program = ts.createProgram({ rootNames: [CELL_FILE_NAME], options: CELL_OPTIONS, host: cellHost(text) });
    const source = program.getSourceFile(CELL_FILE_NAME);
    if (source === undefined || program.getSyntacticDiagnostics(source).length > 0) return null;
    let toolCalls = 0;
    let promiseBatchCalls = 0;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        if (isMemberOfIdentifier(node.expression, "tools")) toolCalls += 1;
        if (isPromiseBatch(node.expression)) promiseBatchCalls += 1;
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return { toolCalls, promiseBatchCalls };
  }
}
