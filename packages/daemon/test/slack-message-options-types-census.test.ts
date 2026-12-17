import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { must } from "./helpers/must.js";

const probePath = fileURLToPath(new URL("../src/domain/gateway/slack/__options_probe.ts", import.meta.url));

function diagnostics(properties: string): readonly ts.Diagnostic[] {
  const source = `import type { OutboundMessageOpts } from "./message.js";\nconst options: OutboundMessageOpts = { sourceLabel: "test"${properties} };\nvoid options;\n`;
  const options: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
  };
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  const fileExists = host.fileExists.bind(host);
  const getSourceFile = host.getSourceFile.bind(host);
  host.readFile = (name) => name === probePath ? source : readFile(name);
  host.fileExists = (name) => name === probePath || fileExists(name);
  host.getSourceFile = (name, language, onError, shouldCreateNewSourceFile) => name === probePath
    ? ts.createSourceFile(name, source, language, true)
    : getSourceFile(name, language, onError, shouldCreateNewSourceFile);
  const program = ts.createProgram({ rootNames: [probePath], options, host });
  return ts.getPreEmitDiagnostics(program).filter((diagnostic) => diagnostic.file?.fileName === probePath);
}

describe("Slack formatter options", () => {
  it("accepts the supported options", () => {
    expect(diagnostics("")).toEqual([]);
  });

  it.each(["extraBlocks", "bodyExcerpt"])("rejects the retired %s option", (key) => {
    const result = diagnostics(`, ${key}: ${key === "extraBlocks" ? "[]" : "1"}`);
    expect(result).toHaveLength(1);
    expect(result[0]?.code).toBe(2353);
    expect(ts.flattenDiagnosticMessageText(must(result[0]).messageText, " ")).toContain(key);
  });
});
