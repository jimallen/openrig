import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import ts from "typescript";

function parse(relative: string): ts.SourceFile {
  const path = fileURLToPath(new URL(relative, import.meta.url));
  return ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
}
function nodes(root: ts.Node): ts.Node[] {
  const found: ts.Node[] = [];
  const visit = (node: ts.Node): void => { found.push(node); node.forEachChild(visit); };
  visit(root);
  return found;
}

describe("seat client-window terminal boundary", () => {
  it("publishes separate domain values and does not format tmux targets in the service", () => {
    const terminal = parse("../src/domain/seat-terminal.ts");
    const declarations = nodes(terminal).filter((node) => ts.isMethodSignature(node) && node.name.getText(terminal) === "switchClientWindow");
    expect(declarations).toHaveLength(1);
    const method = declarations[0];
    if (!method || !ts.isMethodSignature(method)) throw new Error("terminal window-switch capability absent");
    expect(method.parameters.map((p) => p.type?.getText(terminal))).toEqual(["string", "SessionName", "number"]);
    const service = parse("../src/domain/seat-switch-client-service.ts");
    expect(service.text).not.toContain('`=${target}`');
    expect(service.text).not.toContain('`${session}:${windowIndex}`');
  });
});
