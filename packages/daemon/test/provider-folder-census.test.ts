// workspaces-pocg.10.2, workspaces-pocg.10.12 & workspaces-pocg.10.18: provider launch/config modules have one home and no old-path shims.
import { execFileSync } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 9.2 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(9_200) });

const ROOT = resolve(import.meta.dirname, "../../..");
const DOMAIN = join(ROOT, "packages/daemon/src/domain");
const CLAUDE = ["claude-activity-hooks", "claude-code-mode", "claude-config-dir", "claude-managed-launch", "claude-resume-type", "native-claude-setting"];
const CODEX = ["codex-app-server-conversation", "codex-config-write-policy", "codex-daemon-support", "codex-git-add-dirs", "codex-hook-trust", "codex-mcp-servers", "codex-network-default", "codex-pane-patterns", "codex-profile-preflight", "codex-seat-home", "codex-team-workspace", "running-codex-launch"];
const PI = ["pi-extension-policy", "pi-launch-mode", "pi-seat-identity", "pi-skills", "pi-usage-facts", "pi-usage-ledger", "pi-version-notice"];
const MOVED = [...CLAUDE, ...CODEX, ...PI];
const OLD = new Set(MOVED.map((name) => join(DOMAIN, `${name}.js`)));
const OLD_BASE = new Set(MOVED.map((name) => join(DOMAIN, name)));
const SOURCE_PATH_RE = new RegExp(`(?:^|[^A-Za-z0-9_])(?:src/)?domain/(?:${MOVED.join("|")})(?:\\.(?:ts|js))?(?![A-Za-z0-9_.-])`, "gm");
const RELATIVE_PATH_RE = /\.\.?\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+/g;
const STRING_ESCAPE_RE = /\\[^'"\\bfnrtv]/;
const mentionsMoved = (text: string): boolean => MOVED.some((name) => text.includes(name));

/** Inspect literal module references, including import types, dynamic imports and vi.mock. */
function oldReferences(file: string, text: string): string[] {
  if (!mentionsMoved(text) && !STRING_ESCAPE_RE.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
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
  if (!mentionsMoved(text)) return [];
  const hits = [...text.matchAll(SOURCE_PATH_RE)].map((match) => match[0].trim());
  for (const match of text.matchAll(RELATIVE_PATH_RE)) {
    const path = resolve(dirname(file), match[0]);
    const base = path.replace(/\.(?:ts|js)$/, "");
    if (OLD_BASE.has(base)) hits.push(match[0]);
  }
  return hits;
}

describe("provider launch/config modules have one home", () => {
  it("moves each group-A module and leaves no root module or shim", () => {
    expect(MOVED).toHaveLength(25);
    for (const [folder, names] of [["claude", CLAUDE], ["codex", CODEX], ["pi", PI]] as const) for (const name of names) {
      expect(existsSync(join(DOMAIN, `${name}.ts`)), name).toBe(false);
      expect(existsSync(join(DOMAIN, "provider", folder, `${name}.ts`)), name).toBe(true);
    }
    // workspaces-pocg.10.18: permanent pin that ZERO root pi-*.ts files remain under domain/.
    const rootPiFiles = readdirSync(DOMAIN).filter((name) => name.startsWith("pi-") && name.endsWith(".ts"));
    expect(rootPiFiles).toEqual([]);
  });
  it("detects old module references and rejects unrelated paths", () => {
    const fixture = join(DOMAIN, "fixture.ts");
    expect(oldReferences(fixture, 'import "./claude-code-mode.js"; export * from "./codex-seat-home.js"; type T = import("./claude-config-dir.js").T; void import("./codex-pane-patterns.js"); vi.mock("./codex-mcp-servers.js");')).toHaveLength(5);
    expect(oldReferences(fixture, 'import "./provider/claude/claude-code-mode.js";')).toEqual([]);
    const oldPiSkills = "./pi-" + "skills.js";
    expect(oldReferences(fixture, `import "./pi-launch-mode.js"; type U = import("./pi-usage-ledger.js").PiUsage; import "${oldPiSkills}";`)).toEqual(["./pi-launch-mode.js", "./pi-usage-ledger.js", oldPiSkills]);
    expect(oldReferences(fixture, 'import "./provider/pi/pi-launch-mode.js"; type U = import("./provider/pi/pi-usage-ledger.js").PiUsage; import "./provider/pi/pi-skills.js";')).toEqual([]);
    const escaped = 'import "./claude' + String.fromCharCode(92) + 'u002dcode-mode.js";';
    expect(oldReferences(fixture, escaped)).toEqual(["./claude-code-mode.js"]);
  });
  it("detects non-TypeScript imports and source paths, but accepts the new paths", () => {
    const fixture = join(ROOT, "scripts", "probe.mjs");
    const oldImport = '../packages/daemon/src/' + 'domain/' + 'claude-code-mode.js';
    const oldSource = 'packages/daemon/src/' + 'domain/' + 'claude-code-mode.ts';
    const oldPiImport = '../packages/daemon/src/' + 'domain/' + 'pi-launch-mode.js';
    const oldPiSource = 'packages/daemon/src/' + 'domain/' + 'pi-usage-ledger.ts';
    const oldPiSkillsSource = 'packages/daemon/src/' + 'domain/' + 'pi-skills.ts';
    expect(oldTextReferences(fixture, `import "${oldImport}";`)).not.toEqual([]);
    expect(oldTextReferences(fixture, `readFileSync("${oldSource}");`)).not.toEqual([]);
    expect(oldTextReferences(fixture, `import "${oldImport.slice(0, -3)}";`)).not.toEqual([]);
    expect(oldTextReferences(fixture, 'import "../packages/daemon/src/domain/provider/claude/claude-code-mode.js";')).toEqual([]);
    expect(oldTextReferences(fixture, `import "${oldPiImport}";`)).not.toEqual([]);
    expect(oldTextReferences(fixture, `readFileSync("${oldPiSource}");`)).not.toEqual([]);
    expect(oldTextReferences(fixture, `readFileSync("${oldPiSkillsSource}");`)).not.toEqual([]);
    expect(oldTextReferences(fixture, 'import "../packages/daemon/src/domain/provider/pi/pi-launch-mode.js";')).toEqual([]);
    expect(oldTextReferences(fixture, 'readFileSync("packages/daemon/src/domain/provider/pi/pi-usage-ledger.ts");')).toEqual([]);
    expect(oldTextReferences(fixture, 'readFileSync("packages/daemon/src/domain/provider/pi/pi-skills.ts");')).toEqual([]);
  });
  it("has no tracked text reference to an old path", () => {
    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
    const files = tracked;
    expect(files.length).toBeGreaterThan(1000);
    let textFiles = 0;
    const offenders = files.flatMap((file) => {
      const bytes = readFileSync(join(ROOT, file));
      if (bytes.includes(0) || !isUtf8(bytes)) return [];
      textFiles++;
      const text = bytes.toString("utf8");
      const absolute = join(ROOT, file);
      const references = oldTextReferences(absolute, text);
      if (/\.tsx?$/.test(file)) references.push(...oldReferences(absolute, text));
      return references.map((path) => `${relative(ROOT, absolute)}: ${path}`);
    });
    console.log(`provider old-path census: tracked=${String(tracked.length)} scanned=${String(files.length)} text=${String(textFiles)} binary=${String(files.length - textFiles)}`);
    expect(textFiles).toBeGreaterThan(1000);
    expect(offenders).toEqual([]);
  });
});
