// workspaces-pocg.10.13, workspaces-pocg.10.22, & workspaces-pocg.10.34: all 26 workflow-* modules live under domain/workflow/ with zero root workflow-*.ts files, shims, or old-path references.
// Threat: flat root workflow-*.ts shims or stale old-path imports split the workflow bounded context across two directories and let actor-equality, SQL-isolation, and ambient-env guards read a missing or stale module.
import { execFileSync } from "node:child_process";
import { isUtf8 } from "node:buffer";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { censusTimeout } from "./helpers/wait-timeout.js";
// workspaces-8or4: this census costs 12.2 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(12_200) });

const ROOT = resolve(import.meta.dirname, "../../..");
const DOMAIN = join(ROOT, "packages/daemon/src/domain");
const MOVED = [
  "workflow-boot-sweep",
  "workflow-deadline",
  "workflow-exception",
  "workflow-exception-escalation",
  "workflow-exception-readiness",
  "workflow-exception-router",
  "workflow-frontier-guard",
  "workflow-guidance",
  "workflow-human-destination",
  "workflow-instance-store",
  "workflow-instances",
  "workflow-keepalive-arming",
  "workflow-planning-context",
  "workflow-projector",
  "workflow-reconciliation",
  "workflow-rig-directory",
  "workflow-role-context",
  "workflow-role-resolver",
  "workflow-runtime",
  "workflow-runtime-committer",
  "workflow-spec-cache",
  "workflow-specs",
  "workflow-step-trail-log",
  "workflow-step-trails",
  "workflow-types",
  "workflow-validator",
] as const;
const OLD = new Set(MOVED.map((name) => join(DOMAIN, `${name}.js`)));
const OLD_BASE = new Set(MOVED.map((name) => join(DOMAIN, name)));
const SOURCE_PATH_RE = new RegExp(`(?:^|[^A-Za-z0-9_])(?:src/)?domain/(?:${MOVED.join("|")})(?:\\.(?:ts|js))?(?![A-Za-z0-9_.-])`, "gm");
const RELATIVE_PATH_RE = /\.\.?\/(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+/g;
const STRING_ESCAPE_RE = /\\[^'"\\bfnrtv]/;
const mentionsMoved = (text: string): boolean => text.includes("workflow-");

/** Inspect literal module references, including import types, dynamic imports, require, and vi.mock. */
function oldReferences(file: string, text: string): string[] {
  if (!mentionsMoved(text) && !STRING_ESCAPE_RE.test(text)) return [];
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
  const hits: string[] = [];
  function record(node: ts.Node): void {
    if (ts.isStringLiteralLike(node) && node.text.startsWith(".") && OLD.has(resolve(dirname(file), node.text))) {
      hits.push(node.text);
    }
  }
  function visit(node: ts.Node): void {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) record(node.moduleSpecifier);
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) record(node.argument.literal);
    if (
      ts.isCallExpression(node)
      && (node.expression.kind === ts.SyntaxKind.ImportKeyword
        || node.expression.getText(source) === "vi.mock"
        || node.expression.getText(source) === "require")
      && node.arguments[0]
    ) {
      record(node.arguments[0]);
    }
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
    const target = resolve(dirname(file), match[0]);
    const base = target.replace(/\.(?:ts|js)$/, "");
    if (OLD_BASE.has(base)) hits.push(match[0]);
  }
  return hits;
}

describe("workspaces-pocg.10.13, 10.22, & 10.34: workflow folder census", () => {
  it("positive and negative controls detect old workflow paths while accepting domain/workflow/ paths", () => {
    const fixture = join(DOMAIN, "fixture.ts");
    const oldVal = "./workflow-" + "validator.js";
    const oldRole = "./workflow-" + "role-resolver.js";
    const oldGuid = "./workflow-" + "guidance.js";
    const oldDeadline = "./workflow-" + "deadline.js";
    const oldRuntime = "./workflow-" + "runtime.js";
    const oldProjector = "./workflow-" + "projector.js";
    expect(
      oldReferences(
        fixture,
        `import "${oldVal}"; export * from "${oldRole}"; type T = import("${oldGuid}").GuidanceInput; void import("${oldDeadline}"); vi.mock("${oldRuntime}"); import "${oldProjector}";`,
      ),
    ).toHaveLength(6);
    expect(
      oldReferences(
        fixture,
        'import "./workflow/workflow-validator.js"; import "./workflow/workflow-role-resolver.js"; import "./workflow/workflow-guidance.js"; import "./workflow/workflow-deadline.js"; import "./workflow/workflow-runtime.js"; import "./workflow/workflow-projector.js";',
      ),
    ).toEqual([]);

    const scriptFixture = join(ROOT, "scripts", "probe.mjs");
    const oldSrc = "packages/daemon/src/" + "domain/" + "workflow-validator.ts";
    const oldRuntimeSrc = "packages/daemon/src/" + "domain/" + "workflow-runtime.ts";
    const oldProjectorSrc = "packages/daemon/src/" + "domain/" + "workflow-projector.ts";
    expect(oldTextReferences(scriptFixture, `readFileSync("${oldSrc}"); readFileSync("${oldRuntimeSrc}"); readFileSync("${oldProjectorSrc}");`)).toHaveLength(3);
    expect(oldTextReferences(scriptFixture, 'readFileSync("packages/daemon/src/domain/workflow/workflow-validator.ts"); readFileSync("packages/daemon/src/domain/workflow/workflow-runtime.ts"); readFileSync("packages/daemon/src/domain/workflow/workflow-projector.ts");')).toEqual([]);
  });

  it("moves all 26 workflow-* modules into domain/workflow/ with zero root workflow-*.ts files, shims, or old-path references", () => {
    expect(MOVED).toHaveLength(26);
    expect(
      readdirSync(DOMAIN).filter((entry) => /^workflow-.*\.ts$/.test(entry)),
      "zero root workflow-*.ts files remaining",
    ).toEqual([]);
    for (const name of MOVED) {
      expect(existsSync(join(DOMAIN, `${name}.ts`)), `root file ${name}.ts must not exist`).toBe(false);
      expect(existsSync(join(DOMAIN, "workflow", `${name}.ts`)), `moved file workflow/${name}.ts must exist`).toBe(true);
    }

    const tracked = execFileSync("git", ["ls-files", "-z"], { cwd: ROOT, encoding: "utf8" }).split("\0").filter(Boolean);
    expect(tracked.length).toBeGreaterThan(1000);
    let textFiles = 0;
    const offenders = tracked.flatMap((file) => {
      const absolute = join(ROOT, file);
      if (!existsSync(absolute)) return [];
      const bytes = readFileSync(absolute);
      if (bytes.includes(0) || !isUtf8(bytes)) return [];
      textFiles++;
      const text = bytes.toString("utf8");
      const references = oldTextReferences(absolute, text);
      if (/\.tsx?$/.test(file)) references.push(...oldReferences(absolute, text));
      return references.map((hit) => `${relative(ROOT, absolute)}: ${hit}`);
    });
    console.log(`pocg10.13 workflow old-path census: tracked=${String(tracked.length)} scanned=${String(tracked.length)} text=${String(textFiles)} binary=${String(tracked.length - textFiles)}`);
    expect(textFiles).toBeGreaterThan(1000);
    expect(offenders).toEqual([]);
  });
});
