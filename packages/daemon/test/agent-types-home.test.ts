// workspaces-pocg.10 C3 Agent: the seat activity claim lives in domain/agent-activity.ts and the AgentSpec aggregate in
// domain/agent-manifest.ts, not in the shared domain/types.ts. Parsed (TypeScript AST), not grepped.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const DOMAIN = join(import.meta.dirname, "..", "src", "domain");
/** Every name a file declares at its top level (interface, type, class, enum, function, variable), exported or not. */
function declaredNames(file: string): string[] {
  const sf = ts.createSourceFile(file, readFileSync(join(DOMAIN, file), "utf8"), ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) names.push(d.name.getText(sf));
    else if ((ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st) || ts.isFunctionDeclaration(st)) && st.name) names.push(st.name.text);
  }
  return names;
}

const ACTIVITY_TYPES = ["AgentActivity", "AgentActivityEvidenceSource", "AgentActivityState"];
const SPEC_TYPES = ["AgentResources", "AgentSpec", "ImportSpec"];

describe("workspaces-pocg.10 C3 Agent: the Agent types live with their owners", () => {
  it("types.ts declares none of the five Agent types nor ImportSpec (a single-consumer type of AgentSpec the types census then required to move)", () => {
    const here = declaredNames("types.ts");
    expect([...ACTIVITY_TYPES, ...SPEC_TYPES].filter((n) => here.includes(n))).toEqual([]);
  });

  it("agent-activity.ts declares the activity claim types, once each", () => {
    const here = declaredNames("agent-activity.ts");
    for (const n of ACTIVITY_TYPES) expect(here.filter((h) => h === n), n).toHaveLength(1);
  });

  it("agent-manifest.ts declares the AgentSpec aggregate types, once each", () => {
    const here = declaredNames("agent-manifest.ts");
    for (const n of SPEC_TYPES) expect(here.filter((h) => h === n), n).toHaveLength(1);
  });

  it("agent-activity.ts is pure: it imports nothing", () => {
    expect(readFileSync(join(DOMAIN, "agent-activity.ts"), "utf8")).not.toMatch(/^\s*import\b/m);
  });

  it("no domain file keeps a re-export stub of an Agent type from types.ts", () => {
    const text = readFileSync(join(DOMAIN, "types.ts"), "utf8");
    for (const n of [...ACTIVITY_TYPES, ...SPEC_TYPES]) expect(text, n).not.toMatch(new RegExp(String.raw`export\s+(type\s+)?\{[^}]*\b${n}\b[^}]*\}\s+from`));
  });
});
