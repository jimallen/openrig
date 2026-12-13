import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { expect, it, vi } from "vitest";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 8.8 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(8_800) });

function columnFields(source: string, extra: Record<string, string> = {}): string[] {
  const entry = resolve("src/domain/seat/seat-inventory-facts.ts");
  const files = new Map([[entry, source], ...Object.entries(extra).map(([name, text]) => [resolve("src/domain/seat", name), text] as const)]);
  const options: ts.CompilerOptions = { module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext };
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
  const found: Set<string> = new Set();
  for (const exported of checker.getExportsOfModule(module)) {
    const symbol = exported.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(exported) : exported;
    if (!symbol.declarations?.length) throw new Error(`unresolved exported symbol: ${exported.name}`);
    const type = checker.getDeclaredTypeOfSymbol(symbol);
    function inspect(shape: ts.Type): void {
      if (shape.isUnionOrIntersection()) {
        for (const constituent of shape.types) inspect(constituent);
      }
      for (const property of checker.getPropertiesOfType(shape)) {
        const name = property.getName();
        if (/^[a-z][a-z0-9]*_[a-z0-9_]+$/.test(name)) found.add(name);
      }
    }
    inspect(type);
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

it("detects an inherited field in the exported shape", () => {
  expect(columnFields("interface Private { node_id: string }; export interface Fact extends Private { nodeId: string }")).toEqual(["node_id"]);
});

it("detects an intersection field in the exported shape", () => {
  expect(columnFields("interface Private { node_id: string }; export type Fact = Private & { nodeId: string }")).toEqual(["node_id"]);
});

it("detects a picked field in the exported shape", () => {
  expect(columnFields("interface Private { node_id: string; nodeId: string }; export type Fact = Pick<Private, 'node_id'>")).toEqual(["node_id"]);
});

it("detects an omitted-type remainder and accepts a safe Pick", () => {
  const source = "interface Private { node_id: string; nodeId: string }; ";
  expect(columnFields(source + "export type Fact = Omit<Private, 'nodeId'>")).toEqual(["node_id"]);
  expect(columnFields(source + "export type Fact = Pick<Private, 'nodeId'>")).toEqual([]);
});

it("detects a union field in the exported shape", () => {
  expect(columnFields("interface Private { node_id: string }; export type Fact = Private | { nodeId: string }")).toEqual(["node_id"]);
});

it("seat inventory fact exports contain no database-column-named fields", () => {
  const source = readFileSync("src/domain/seat/seat-inventory-facts.ts", "utf8");
  expect(source).toContain("interface SeatInventoryFacts");
  expect(columnFields(source)).toEqual([]);
});
