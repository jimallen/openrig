// workspaces-pocg.10.14 + workspaces-pocg.10.31: all 8 skill-* domain modules live under domain/skill/ with zero root
// skill-*.ts files, shims, or old-path references.
// Threat line: Flat root skill-*.ts shims or stale domain/skill-* imports split the skill bounded context across two
// directories and let path/trust guards miss moved modules.
import { execFileSync } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";

const ROOT = resolve(import.meta.dirname, "../../..");
const DOMAIN = join(ROOT, "packages/daemon/src/domain");
const SKILL = [
  "skill-audit",
  "skill-catalog",
  "skill-catalog-git-judge",
  "skill-catalog-repository-reads",
  "skill-catalog-tree-reads",
  "skill-discovery",
  "skill-library-discovery",
  "skill-mirror-drift",
] as const;
const OLD = new Set(SKILL.map((name) => join(DOMAIN, `${name}.js`)));
const OLD_BASE = new Set(SKILL.map((name) => join(DOMAIN, name)));
const SOURCE_PATH_RE = new RegExp(`(?:^|[^A-Za-z0-9_])(?:src/)?domain/(?:${SKILL.join("|")})(?:\\.(?:ts|js))?(?![A-Za-z0-9_.-])`, "gm");
const RELATIVE_PATH_RE = /\.\.?\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+/g;
// Lossless AST prefilter: a TS string/template literal whose decoded value contains "skill-" must either contain
// literal "skill" or escape at least one character via \u, \x, or line continuation (\ + newline).
const STRING_ESCAPE_RE = /\\(?:u|x|\r?\n)/;

function mightReferenceOldSkillPath(text: string): boolean {
  return text.includes("skill") || STRING_ESCAPE_RE.test(text);
}

/** Inspect literal module references, including import types, dynamic imports and vi.mock. */
function oldReferences(file: string, text: string): string[] {
  if (!mightReferenceOldSkillPath(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const hits: string[] = [];
  function record(node: ts.Node): void {
    if (ts.isStringLiteralLike(node) && node.text.startsWith(".") && OLD.has(resolve(dirname(file), node.text))) hits.push(node.text);
  }
  function visit(node: ts.Node): void {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) record(node.moduleSpecifier);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) record(node.argument.literal);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword || node.expression.getText(source) === "vi.mock" || node.expression.getText(source) === "require") && node.arguments[0]) record(node.arguments[0]);
    ts.forEachChild(node, visit);
  }
  visit(source);
  return hits;
}

/** Find source-path text and relative module specifiers in any tracked text format. */
function oldTextReferences(file: string, text: string): string[] {
  if (!text.includes("skill-")) return [];
  const hits = [...text.matchAll(SOURCE_PATH_RE)].map((match) => match[0].trim());
  for (const match of text.matchAll(RELATIVE_PATH_RE)) {
    const path = resolve(dirname(file), match[0]);
    const base = path.replace(/\.(?:ts|js)$/, "");
    if (OLD_BASE.has(base)) hits.push(match[0]);
  }
  return hits;
}

describe("domain/skill/ bounded context folder census (threat: flat root skill-*.ts shims or stale domain/skill-* imports split the skill bounded context across two directories and let path/trust guards miss moved modules)", () => {
  it("moves all 8 skill-* modules into domain/skill/ with zero root skill-*.ts files, shims, or old-path references", () => {
    expect(SKILL).toHaveLength(8);
    for (const name of SKILL) {
      expect(existsSync(join(DOMAIN, `${name}.ts`)), name).toBe(false);
      expect(existsSync(join(DOMAIN, "skill", `${name}.ts`)), name).toBe(true);
    }
    expect(readdirSync(DOMAIN).filter((entry) => /^skill-.*\.ts$/.test(entry))).toEqual([]);
  });

  it("has no tracked AST or text reference to an old domain/skill-* root path", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
    expect(tracked.length).toBeGreaterThan(1000);
    let textFiles = 0;
    let astParsed = 0;
    const offenders = tracked.flatMap((file) => {
      const bytes = readFileSync(join(ROOT, file));
      if (bytes.includes(0) || !isUtf8(bytes)) return [];
      textFiles++;
      const text = bytes.toString("utf8");
      const absolute = join(ROOT, file);
      const references = oldTextReferences(absolute, text);
      if (/\.tsx?$/.test(file) && mightReferenceOldSkillPath(text)) {
        astParsed++;
        references.push(...oldReferences(absolute, text));
      }
      return references.map((path) => `${relative(ROOT, absolute)}: ${path}`);
    });
    console.log(`skill old-path census: tracked=${String(tracked.length)} scanned=${String(tracked.length)} text=${String(textFiles)} astParsed=${String(astParsed)} binary=${String(tracked.length - textFiles)}`);
    expect(textFiles).toBeGreaterThan(1000);
    expect(offenders).toEqual([]);
  }, 20_000 * MAX_LOAD_SCALE);

  it("detects planted old-path module references and accepts domain/skill/ and adapters/skill-catalog-* paths", () => {
    const fixture = join(DOMAIN, "fixture.ts");
    expect(
      oldReferences(
        fixture,
        'import "./skill-audit.js"; export * from "./skill-catalog-git-judge.js"; type T = import("./skill-discovery.js").T; void import("./skill-mirror-drift.js"); vi.mock("./skill-discovery.js"); import "./skill-catalog.js"; import "./skill-library-discovery.js"; import "./skill-catalog-repository-reads.js"; import "./skill-catalog-tree-reads.js";',
      ),
    ).toHaveLength(9);
    expect(
      oldReferences(
        fixture,
        'import "./skill/skill-audit.js"; import "./skill/skill-catalog.js"; import "./skill/skill-discovery.js"; import "./skill/skill-library-discovery.js"; import "../adapters/skill-catalog-tree-reads.js"; import "../adapters/skill-catalog-git-reads.js";',
      ),
    ).toEqual([]);
    const escapedDash = 'import "./skill' + String.fromCharCode(92) + 'u002daudit.js";';
    expect(oldReferences(fixture, escapedDash)).toEqual(["./skill-audit.js"]);
    const escapedLeadingS = 'import "./' + String.fromCharCode(92) + 'u0073kill-audit.js";';
    expect(oldReferences(fixture, escapedLeadingS)).toEqual(["./skill-audit.js"]);
    const hexEscaped = 'import "./' + String.fromCharCode(92) + 'x73kill-audit.js";';
    expect(oldReferences(fixture, hexEscaped)).toEqual(["./skill-audit.js"]);
  });

  it("detects non-TypeScript imports and source paths, and accepts domain/skill/ and adapters/skill-catalog-* paths", () => {
    const fixture = join(ROOT, "scripts", "probe.mjs");
    const oldImport = "../packages/daemon/src/" + "domain/" + "skill-discovery.js";
    const oldSource = "packages/daemon/src/" + "domain/" + "skill-audit.ts";
    const oldCatalog = "packages/daemon/src/" + "domain/" + "skill-catalog.ts";
    const oldLibrary = "../packages/daemon/src/" + "domain/" + "skill-library-discovery.js";
    expect(oldTextReferences(fixture, `import "${oldImport}";`)).not.toEqual([]);
    expect(oldTextReferences(fixture, `readFileSync("${oldSource}");`)).not.toEqual([]);
    expect(oldTextReferences(fixture, `readFileSync("${oldCatalog}");`)).not.toEqual([]);
    expect(oldTextReferences(fixture, `import "${oldLibrary}";`)).not.toEqual([]);
    expect(oldTextReferences(fixture, `import "${oldImport.slice(0, -3)}";`)).not.toEqual([]);
    expect(oldTextReferences(fixture, 'import "../packages/daemon/src/domain/skill/skill-discovery.js";')).toEqual([]);
    expect(oldTextReferences(fixture, 'readFileSync("packages/daemon/src/domain/skill/skill-audit.ts");')).toEqual([]);
    expect(oldTextReferences(fixture, 'import "../packages/daemon/src/adapters/skill-catalog-tree-reads.js";')).toEqual([]);
    expect(oldTextReferences(fixture, 'import "../packages/daemon/src/adapters/skill-catalog-git-reads.js";')).toEqual([]);
  });
});
