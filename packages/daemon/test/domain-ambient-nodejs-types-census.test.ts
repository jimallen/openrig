// workspaces-43k2.75 (HEX-001/HEX-002): the domain and its ports speak domain-owned value types
// (HostEnvVars, HostPlatform, ProcessSignal, TimerHandle), never ambient NodeJS.* types from @types/node.
//
// Census (instrument: the TypeScript AST parser over every file the daemon build compiles under
// packages/daemon/src/domain, helpers/fork-hexagonal-boundary.ts).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { DAEMON_ROOT, DOMAIN_DIR, listDomainFiles } from "./helpers/fork-hexagonal-boundary.js";

interface NodeJsTypeHit {
  readonly file: string;
  readonly line: number;
  readonly symbol: string;
}

/** Walk up QualifiedName / PropertyAccessExpression chains to report the full reference (e.g. `NodeJS.Timeout` or `globalThis.NodeJS.ProcessEnv`). */
function qualifiedReferenceText(identifier: ts.Identifier, sf: ts.SourceFile): string {
  let root: ts.Node = identifier;
  while (ts.isQualifiedName(root.parent) || ts.isPropertyAccessExpression(root.parent)) {
    root = root.parent;
  }
  return root.getText(sf);
}

/** Find every ambient `NodeJS` identifier reference in TypeScript source (ignores comments and string literals). */
function scanNodeJsReferences(file: string, source: string): NodeJsTypeHit[] {
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const hits: NodeJsTypeHit[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === "NodeJS") {
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      hits.push({
        file,
        line: line + 1,
        symbol: qualifiedReferenceText(node, sf),
      });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return hits;
}

function formatHit(hit: NodeJsTypeHit): string {
  return `${hit.file}:${String(hit.line)} ${hit.symbol}`;
}

/**
 * Temporary 1-file exclusion owned by workspaces-43k2.74 (in flight in another worktree).
 * Exact lines and symbols are pinned so no new ambient NodeJS.* reference can land even here;
 * remove this exclusion when workspaces-43k2.74 lands.
 */
const EXCLUDED_FILE_43K2_74 = "src/domain/transcript-rotation.ts";
const PINNED_RESIDUAL_43K2_74: readonly string[] = [
  "src/domain/transcript-rotation.ts:158 NodeJS.Timeout",
  "src/domain/transcript-rotation.ts:305 NodeJS.Timeout",
];

const domainFiles = listDomainFiles();

describe("43k2.75: domain ambient NodeJS.* type census", () => {
  it("positive control: the scanner catches synthetic NodeJS.Timeout, NodeJS.ProcessEnv, NodeJS.Signals, NodeJS.Platform and ignores comments/strings/domain types", () => {
    const synthetic = [
      "let t: NodeJS.Timeout | undefined;",
      "export function readEnv(env: NodeJS.ProcessEnv): string | undefined { return env['HOME']; }",
      "export interface RunResult { signal?: NodeJS.Signals | null; }",
      "export function fits(platform: NodeJS.Platform): boolean { return platform === 'darwin'; }",
      "export type Wrapped = Readonly<NodeJS.ProcessEnv>;",
      "export type Global = globalThis.NodeJS.Timeout;",
    ].join("\n");

    expect(scanNodeJsReferences("synthetic.ts", synthetic).map(formatHit)).toEqual([
      "synthetic.ts:1 NodeJS.Timeout",
      "synthetic.ts:2 NodeJS.ProcessEnv",
      "synthetic.ts:3 NodeJS.Signals",
      "synthetic.ts:4 NodeJS.Platform",
      "synthetic.ts:5 NodeJS.ProcessEnv",
      "synthetic.ts:6 globalThis.NodeJS.Timeout",
    ]);

    const clean = [
      "// NodeJS.Timeout in a comment must not count",
      "/* NodeJS.ProcessEnv in a block comment must not count */",
      'export const note = "NodeJS.Signals and NodeJS.Platform in strings must not count";',
      "export type Env = Readonly<Record<string, string | undefined>>;",
      "export interface TimerHandle { cancel(): void }",
    ].join("\n");
    expect(scanNodeJsReferences("clean.ts", clean)).toEqual([]);
  });

  it("positive control: the census covers every TypeScript source under src/domain and detects real NodeJS.* references in src/adapters", () => {
    const walk = (rel: string): string[] => readdirSync(path.join(DAEMON_ROOT, rel), { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? walk(`${rel}/${entry.name}`) : entry.isFile() ? [`${rel}/${entry.name}`] : []);
    const onDisk = walk(DOMAIN_DIR).filter((f) => /\.[cm]?tsx?$/.test(f));
    expect(domainFiles.length).toBeGreaterThan(500);
    expect(domainFiles).toContain("src/domain/host-environment.ts");
    expect(domainFiles.some((f) => f.startsWith("src/domain/provider/"))).toBe(true);
    expect(onDisk.filter((f) => !domainFiles.includes(f))).toEqual([]);

    const adapterFiles = walk("src/adapters").filter((f) => /\.[cm]?tsx?$/.test(f));
    const adapterHits = adapterFiles.flatMap((file) =>
      scanNodeJsReferences(file, readFileSync(path.join(DAEMON_ROOT, file), "utf8")));
    expect(adapterHits.length).toBeGreaterThan(0);
  });

  it("holds 0 ambient NodeJS.* references across src/domain (excluding only the pinned 2-line residual in transcript-rotation.ts for workspaces-43k2.74)", () => {
    const allHits = domainFiles.flatMap((file) =>
      scanNodeJsReferences(file, readFileSync(path.join(DAEMON_ROOT, file), "utf8")));

    const inScopeHits = allHits.filter((hit) => hit.file !== EXCLUDED_FILE_43K2_74);
    const residualHits = allHits.filter((hit) => hit.file === EXCLUDED_FILE_43K2_74);

    expect(inScopeHits.map(formatHit)).toEqual([]);
    expect(residualHits.map(formatHit)).toEqual([...PINNED_RESIDUAL_43K2_74]);
  });
});
