import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

// workspaces-ij3o removes these mixed SQL/policy delegates after pocg.9.22. Counts may only fall.
const legacy: Record<string, number> = {
  "adapters/sqlite-rehydrate-snapshot-facts.ts:assessCurrentStateRehydrateEligibility": 1,
  "adapters/sqlite-rehydrate-snapshot-facts.ts:snapshotMatchesCurrentOccupants": 1,
  "adapters/sqlite-seat-rehydrate-capture.ts:captureCurrentStateForSeat": 1,
  "domain/rehydrate-eligibility.ts:assessCurrentStateRehydrateEligibility": 1,
  "routes/startup.ts:captureCurrentStateForSeat": 1,
  "routes/startup.ts:snapshotMatchesCurrentOccupants": 1,
};
const names = new Set(["assessCurrentStateRehydrateEligibility", "snapshotMatchesCurrentOccupants", "captureCurrentStateForSeat"]);
function calls(text: string): string[] {
  const source = ts.createSourceFile("source.ts", text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const aliases = new Map([...names].map((name) => [name, name]));
  const namespaces = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || !statement.moduleSpecifier.text.endsWith("/rehydrate-eligibility.js")) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings)) namespaces.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) for (const binding of bindings.elements) {
      const original = binding.propertyName?.text ?? binding.name.text;
      if (names.has(original)) aliases.set(binding.name.text, original);
    }
  }
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isIdentifier(callee)) { const name = aliases.get(callee.text); if (name) found.push(name); }
      else if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && namespaces.has(callee.expression.text) && names.has(callee.name.text)) found.push(callee.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

it("legacy rehydrate helper calls can only fall, with a live population and syntax controls", () => {
  expect(calls("assessCurrentStateRehydrateEligibility(db); // snapshotMatchesCurrentOccupants()\n")).toEqual(["assessCurrentStateRehydrateEligibility"]);
  expect(calls('import { snapshotMatchesCurrentOccupants as match } from "../domain/rehydrate-eligibility.js"; match();')).toEqual(["snapshotMatchesCurrentOccupants"]);
  expect(calls('import * as legacy from "../domain/rehydrate-eligibility.js"; legacy.captureCurrentStateForSeat();')).toEqual(["captureCurrentStateForSeat"]);
  const root = path.resolve(import.meta.dirname, "..");
  const files = execFileSync("git", ["ls-files", "src"], { cwd: root, encoding: "utf8" }).trim().split("\n").filter((name) => name.endsWith(".ts"));
  expect(files.length).toBeGreaterThan(0);
  const actual: Record<string, number> = {};
  for (const file of files) for (const name of calls(readFileSync(path.join(root, file), "utf8"))) {
    const key = `${file.slice("src/".length)}:${name}`;
    actual[key] = (actual[key] ?? 0) + 1;
  }
  expect(Object.keys(actual).length).toBeGreaterThan(0);
  expect(Object.entries(actual).filter(([key, count]) => count > (legacy[key] ?? 0))).toEqual([]);
});
