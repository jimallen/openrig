// workspaces-pocg.10.2: provider launch/config modules have one home and no old-path shims.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../../..");
const DOMAIN = join(ROOT, "packages/daemon/src/domain");
const CLAUDE = ["claude-activity-hooks", "claude-code-mode", "claude-config-dir", "claude-managed-launch", "claude-resume-type", "native-claude-setting"];
const CODEX = ["codex-app-server-conversation", "codex-config-write-policy", "codex-daemon-support", "codex-git-add-dirs", "codex-hook-trust", "codex-mcp-servers", "codex-network-default", "codex-pane-patterns", "codex-profile-preflight", "codex-seat-home", "codex-team-workspace", "running-codex-launch"];
const MOVED = [...CLAUDE, ...CODEX];
const OLD = new Set(MOVED.map((name) => join(DOMAIN, `${name}.js`)));

/** Inspect literal module references, including import types, dynamic imports and vi.mock. */
function oldReferences(file: string, text: string): string[] {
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

describe("provider launch/config modules have one home", () => {
  it("moves each group-A module and leaves no root module or shim", () => {
    expect(MOVED).toHaveLength(18);
    for (const [folder, names] of [["claude", CLAUDE], ["codex", CODEX]] as const) for (const name of names) {
      expect(existsSync(join(DOMAIN, `${name}.ts`)), name).toBe(false);
      expect(existsSync(join(DOMAIN, "provider", folder, `${name}.ts`)), name).toBe(true);
    }
  });
  it("detects old module references and rejects unrelated paths", () => {
    const fixture = join(DOMAIN, "fixture.ts");
    expect(oldReferences(fixture, 'import "./claude-code-mode.js"; export * from "./codex-seat-home.js"; type T = import("./claude-config-dir.js").T; void import("./codex-pane-patterns.js"); vi.mock("./codex-mcp-servers.js");')).toHaveLength(5);
    expect(oldReferences(fixture, 'import "./provider/claude/claude-code-mode.js";')).toEqual([]);
  });
  it("has no tracked TypeScript module reference to an old path", () => {
    const files = execFileSync("git", ["ls-files", "--", "*.ts", "*.tsx"], { cwd: ROOT, encoding: "utf8" }).trim().split("\n").filter(Boolean);
    expect(files.length).toBeGreaterThan(1000);
    const offenders = files.flatMap((file) => oldReferences(join(ROOT, file), readFileSync(join(ROOT, file), "utf8")).map((path) => `${relative(ROOT, join(ROOT, file))}: ${path}`));
    expect(offenders).toEqual([]);
  });
});
