// workspaces-pocg.10 C3 Startup: the startup vocabulary lives in domain/startup-block.ts, not in the shared domain/types.ts, and the
// module is a leaf (it imports nothing). Parsed (TypeScript AST), not grepped.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const DOMAIN = join(import.meta.dirname, "..", "src", "domain");

/** Every name a file declares at its top level (interface, type, class, enum, function, variable), exported or not. */
function declaredNames(file: string, text = readFileSync(join(DOMAIN, file), "utf8")): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const names: string[] = [];
  for (const st of sf.statements) {
    if (ts.isVariableStatement(st)) for (const d of st.declarationList.declarations) names.push(d.name.getText(sf));
    else if ((ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || ts.isClassDeclaration(st) || ts.isEnumDeclaration(st) || ts.isFunctionDeclaration(st)) && st.name) names.push(st.name.text);
  }
  return names;
}

/** The module specifiers a file imports or re-exports from, in order (value, type and `import("...")` types alike). */
function moduleSpecifiers(file: string, text = readFileSync(join(DOMAIN, file), "utf8")): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const visit = (n: ts.Node): void => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) out.push(n.moduleSpecifier.text);
    else if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument) && ts.isStringLiteral(n.argument.literal)) out.push(n.argument.literal.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

const STARTUP_TYPES = ["StartupAction", "StartupBlock", "StartupFile", "StartupProofSelection"];

describe("workspaces-pocg.10 C3 Startup: the startup vocabulary lives with its own module", () => {
  it("the readers see what a file declares and imports, and are not fooled by a name in a comment or a string", () => {
    const text = 'import type { A } from "./a.js";\nexport type { B } from "./b.js";\ntype C = import("./c.js").D;\ninterface Local { a: 1 }\nexport const V = 1, W = 2;\n// interface Fake {}\nconst s = "import x from \\"./nope.js\\"";';
    expect(declaredNames("x.ts", text)).toEqual(["C", "Local", "V", "W", "s"]);
    expect(moduleSpecifiers("x.ts", text)).toEqual(["./a.js", "./b.js", "./c.js"]);
    expect(declaredNames("types.ts")).toContain("Rig");
    // Positive-control floor (not a pin): 41 at a3e339624; about 30 after workspaces-pocg.10.26.
    expect(declaredNames("types.ts").length).toBeGreaterThan(20);
  });

  it("types.ts declares none of the startup types", () => {
    const here = declaredNames("types.ts");
    expect(STARTUP_TYPES.filter((n) => here.includes(n))).toEqual([]);
  });

  it("startup-block.ts declares each of them once", () => {
    const here = declaredNames("startup-block.ts");
    for (const n of STARTUP_TYPES) expect(here.filter((h) => h === n), n).toHaveLength(1);
  });

  it("startup-block.ts is a leaf: it imports nothing, so every module that needs the startup vocabulary can depend on it", () => {
    expect(moduleSpecifiers("startup-block.ts")).toEqual([]);
  });
});
