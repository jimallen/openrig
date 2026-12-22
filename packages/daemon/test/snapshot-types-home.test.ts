// workspaces-pocg.10 C3: the Snapshot aggregate's types live with the snapshot port (domain/snapshot-repository.ts) and
// ExpansionPodFragment lives with the expansion service, not in the shared domain/types.ts. Parsed (TypeScript AST), not grepped.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const DOMAIN = join(import.meta.dirname, "..", "src", "domain");

/** Every name a file declares at its top level (interface, type, class, enum, function, variable), exported or not. */
export function declaredNames(file: string, text: string = readFileSync(join(DOMAIN, file), "utf8")): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) names.push(d.name.getText(sf));
    else if ((ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st) || ts.isFunctionDeclaration(st)) && st.name) names.push(st.name.text);
  }
  return names;
}

const SNAPSHOT_TYPES = ["NodeStartupSnapshot", "PersistedProjectionEntry", "Snapshot", "SnapshotData", "SnapshotOccupantState", "SnapshotTopologyRoster"];
const EXPANSION_TYPE = "ExpansionPodFragment";

describe("workspaces-pocg.10 C3: Snapshot and Expansion types live with their owners", () => {
  it("the reader sees what a file declares, exported or not, and is not fooled by a name in a comment or a string", () => {
    const names = declaredNames("x.ts", 'interface Local { a: 1 }\nexport type T = 1;\nexport const V = 1, W = 2;\nexport function f() {}\n// interface Fake {}\nconst s = "interface Fake2 {}";');
    expect(names).toEqual(["Local", "T", "V", "W", "f", "s"]);
    expect(declaredNames("types.ts")).toContain("Rig");
    // Positive-control floor (not a pin): 41 at a3e339624; about 30 after workspaces-pocg.10.26.
    expect(declaredNames("types.ts").length).toBeGreaterThan(20);
  });

  it("types.ts declares none of the Snapshot aggregate types and not ExpansionPodFragment", () => {
    const here = declaredNames("types.ts");
    expect([...SNAPSHOT_TYPES, EXPANSION_TYPE].filter((n) => here.includes(n))).toEqual([]);
  });

  it("snapshot-repository.ts declares the Snapshot aggregate types, once each", () => {
    const here = declaredNames("snapshot-repository.ts");
    for (const n of SNAPSHOT_TYPES) expect(here.filter((h) => h === n), n).toHaveLength(1);
  });

  it("rig-expansion-service.ts declares ExpansionPodFragment, once", () => {
    expect(declaredNames("rig-expansion-service.ts").filter((h) => h === EXPANSION_TYPE)).toHaveLength(1);
  });
});
