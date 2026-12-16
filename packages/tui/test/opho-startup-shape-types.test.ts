import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import ts from "typescript";

const root = resolve(import.meta.dirname, "../../..");
const target = resolve(root, "packages/tui/src/startup-lines.ts");
const configPath = resolve(root, "packages/tui/tsconfig.json");
const config = ts.readConfigFile(configPath, path => ts.sys.readFile(path));
if (config.error) throw new Error(ts.flattenDiagnosticMessageText(config.error.messageText, "\n"));
const options = ts.parseJsonConfigFileContent(config.config, ts.sys, resolve(root, "packages/tui")).options;
const source = readFileSync(target, "utf8");
function errorsWith(text: string): string[] {
  const host = ts.createCompilerHost(options);
  const readFile = host.readFile.bind(host);
  host.readFile = file => resolve(file) === target ? text : readFile(file);
  const program = ts.createProgram([target], { ...options, noEmit: true }, host);
  return ts.getPreEmitDiagnostics(program)
    .filter((d): d is ts.Diagnostic & { file: ts.SourceFile } =>
      d.category === ts.DiagnosticCategory.Error && d.file !== undefined && resolve(d.file.fileName) === target)
    .map(d => {
      const fields: string[] = [];
      const position = d.start ?? 0;
      const visit = (node: ts.Node): void => {
        if (position < node.getFullStart() || position >= node.getEnd()) return;
        if (ts.isPropertyAssignment(node)) fields.push(node.name.getText(d.file));
        ts.forEachChild(node, visit);
      };
      visit(d.file);
      return `${fields.join(".")}: ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`;
    });
}
describe("startup shape tables track the declared types", () => {
  it("typechecks the unchanged validators", () => { expect(errorsWith(source)).toEqual([]); });
  it.each([
    ["observed", "export interface StartupObserved {", "export interface StartupObserved { futureRequired: string;", "futureRequired"],
    ["seat", "export interface StartupSeat {", "export interface StartupSeat { futureRequired: string;", "futureRequired"],
    ["rig", "export interface StartupRig {", "export interface StartupRig { futureRequired: string;", "futureRequired"],
    ["prerequisites", "export interface StartupPrerequisites {", "export interface StartupPrerequisites { futureRequired: string;", "futureRequired"],
    ["optional seat field", "export interface StartupSeat {", "export interface StartupSeat { futureOptional?: string;", "futureOptional"],
    ["changed field type", "model: string | null;", "model: number | null;", "model"],
    ["widened runtime type", "runtime: string | null;", "runtime: string | number | null;", "runtime"],
    ["widened observed state", "state: string; detail: string;", "state: string | number; detail: string;", "state"],
    ["widened rig name", "rigName: string; seats:", "rigName: string | number; seats:", "rigName"],
    ["widened prerequisite", "codex: string; claudeCode: string", "codex: string | number; claudeCode: string", "codex"],
    ["widened optional reason", "reason?: string;", "reason?: string | number;", "reason"],
  ])("rejects %s type changes without a matching validator", (_name, from, to, field) => {
    expect(source.split(from)).toHaveLength(2);
    expect(errorsWith(source.replace(from, to)).some(message => message.includes(field))).toBe(true);
  });
});
