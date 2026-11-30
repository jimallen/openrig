import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

function columnFields(source: string, extra: Record<string, string> = {}): string[] {
  const entry = resolve("src/domain/seat/seat-inventory-facts.ts");
  const files = new Map([[entry, source], ...Object.entries(extra).map(([name, text]) => [resolve("src/domain/seat", name), text] as const)]);
  const options: ts.CompilerOptions = { noLib: true, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext };
  const host = ts.createCompilerHost(options);
  const read = host.readFile.bind(host);
  const exists = host.fileExists.bind(host);
  host.readFile = (name) => files.get(resolve(name)) ?? read(name);
  host.fileExists = (name) => files.has(resolve(name)) || exists(name);
  const program = ts.createProgram([entry], options, host);
  const file = program.getSourceFile(entry);
  if (!file) throw new Error("seat inventory facts were not loaded");
  const checker = program.getTypeChecker();
  const module = checker.getSymbolAtLocation(file);
  if (!module) throw new Error("seat inventory facts have no module exports");
  const found = new Set<string>();
  for (const exported of checker.getExportsOfModule(module)) {
    const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    if (!symbol.declarations?.length) throw new Error(`unresolved exported symbol: ${exported.name}`);
    for (const declaration of symbol.declarations) {
      function visit(node: ts.Node): void {
        if (ts.isPropertySignature(node) && node.name) {
          const name = node.name.getText().replace(/^["']|["']$/g, "");
          if (/^[a-z][a-z0-9]*_[a-z0-9_]+$/.test(name)) found.add(name);
        }
        ts.forEachChild(node, visit);
      }
      visit(declaration);
    }
  }
  return [...found].sort();
}

it("detects database-shaped exports and ignores private declarations", () => {
  expect(columnFields("export interface Fact { node_id: string }")).toEqual(["node_id"]);
  expect(columnFields("export type Fact = { node_id: string }")).toEqual(["node_id"]);
  expect(columnFields("export interface Fact { nodeId: string }")).toEqual([]);
  expect(columnFields("interface Fact { node_id: string }; export type { Fact };")).toEqual(["node_id"]);
  expect(columnFields("interface Fact { node_id: string }; export type { Fact as Other };")).toEqual(["node_id"]);
  expect(columnFields("interface Private { node_id: string }; export interface Fact { nodeId: string }")).toEqual([]);
  expect(() => columnFields('export type { Missing } from "./absent.js";')).toThrow("unresolved exported symbol");
  expect(columnFields('export type { Fact as Other } from "./census-fixture.js";', {
    "census-fixture.ts": "export interface Fact { node_id: string }",
  })).toEqual(["node_id"]);
});

it("seat inventory fact exports contain no database-column-named fields", () => {
  const source = readFileSync("src/domain/seat/seat-inventory-facts.ts", "utf8");
  expect(source).toContain("interface SeatInventoryFacts");
  expect(columnFields(source)).toEqual([]);
});
