import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import ts from "typescript";
import { must } from "./helpers/must.js";

const probePath = fileURLToPath(new URL("../src/domain/terminal/__options_probe.ts", import.meta.url));

function diagnostics(type: "ComposeContext" | "TerminalServiceDeps", property: string): readonly ts.Diagnostic[] {
  const source = `import type { ComposeContext } from "./view-composer.js";\nimport type { TerminalServiceDeps } from "./terminal-service.js";\ndeclare const base: ${type};\nconst options: ${type} = { ...base${property} };\nvoid options;\n`;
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

describe("internal terminal options", () => {
  it.each(["ComposeContext", "TerminalServiceDeps"] as const)("accepts supported %s options", (type) => {
    expect(diagnostics(type, "")).toEqual([]);
  });

  it.each([
    ["ComposeContext", "localTmux", '"tmux"'],
    ["ComposeContext", "localTmuxServer", '[]'],
    ["TerminalServiceDeps", "resolveLocalTmux", '() => null'],
  ] as const)("rejects the retired %s.%s option", (type, key, value) => {
    const result = diagnostics(type, `, ${key}: ${value}`);
    expect(result).toHaveLength(1);
    expect([2353, 2561]).toContain(result[0]?.code);
    expect(ts.flattenDiagnosticMessageText(must(result[0]).messageText, " ")).toContain(key);
  });
});
