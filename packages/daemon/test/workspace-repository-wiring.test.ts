import { readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { UNAVAILABLE_WORKSPACE_REPOSITORY, WorkspaceRepositoryUnavailableError } from "../src/domain/workspace-repository.js";

/**
 * workspaces-pocg.3 step 4b: the workspace repository (domain/workspace-repository.ts) is HANDED to every reader (startup.ts builds the node adapter and passes it down); no reader finds it
 * in a module. Censuses over every file under src/, each a TypeScript parse, each with a positive control (the population it filtered is counted); and a table that pins what a reader
 * handed none is told, so the fallback never answers "not a repository" for a question git was never asked.
 */
const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? walk(nodePath.join(dir, entry.name)) : entry.isFile() && entry.name.endsWith(".ts") ? [nodePath.join(dir, entry.name)] : []);
const files = walk(SRC).map((abs) => ({ rel: nodePath.relative(SRC, abs), source: ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true) }));

interface Site { rel: string; args: string; line: number }

function sitesOf(name: string, kind: "new" | "call"): Site[] {
  const found: Site[] = [];
  for (const { rel, source } of files) {
    const visit = (node: ts.Node): void => {
      if ((kind === "new" ? ts.isNewExpression(node) : ts.isCallExpression(node)) && (node as ts.CallExpression).expression.getText(source).split(".").pop() === name) {
        const call = node as ts.CallExpression | ts.NewExpression;
        found.push({ rel, args: (call.arguments ?? []).map((arg) => arg.getText(source)).join(", "), line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1 });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

describe("no module-level workspace-repository state in src", () => {
  it("nothing installs, holds or reads a workspace repository from a module", () => {
    expect(files.length, "positive control: the census parsed the daemon's source").toBeGreaterThan(500);
    const offenders: string[] = [];
    for (const { rel, source } of files) {
      if (/\binstall\w*WorkspaceRepository\b|\binstalledWorkspaceRepository\b|\bNO_WORKSPACE_REPOSITORY\b/.test(source.getFullText())) offenders.push(`${rel}: an install/installed/fallback-global accessor`);
      for (const statement of source.statements) {
        if (!ts.isVariableStatement(statement) || statement.declarationList.flags & ts.NodeFlags.Const) continue;
        const declared = statement.declarationList.declarations.map((d) => d.getText(source)).join(" ");
        if (/WorkspaceRepository/.test(declared)) offenders.push(`${rel}: a module-level let/var holds ${declared.slice(0, 60)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the only module-level WorkspaceRepository value is the honest unavailable one", () => {
    const port = files.find((f) => f.rel === "domain/workspace-repository.ts")!;
    const values = port.source.statements.filter(ts.isVariableStatement).flatMap((s) => s.declarationList.declarations)
      .filter((d) => d.type?.getText(port.source) === "WorkspaceRepository").map((d) => d.name.getText(port.source));
    expect(values).toEqual(["UNAVAILABLE_WORKSPACE_REPOSITORY"]);
  });
});

/** Every class that reaches git through the workspace repository, how many constructions src holds, and the argument text each must carry. */
const TAKERS: Array<[name: string, constructions: number, dep: string]> = [
  ["ClaudeCodeAdapter", 1, "workspaceRepository"],
  ["CodexRuntimeAdapter", 1, "workspaceRepository"],
  ["PiRuntimeAdapter", 1, "workspaceRepository"],
  ["OmpRuntimeAdapter", 1, "workspaceRepository"],
  ["StubRuntimeAdapter", 1, "workspaceRepository"],
  ["NodeLauncher", 1, "workspaceRepository"],
  ["BootstrapOrchestrator", 1, "workspaceRepository"],
  ["RestoreOrchestrator", 1, "workspaceRepository"],
  ["WorkflowRuntime", 1, "workspaceRepository"],
  ["WorkflowProjector", 1, "workspaceRepository"],
  ["ReviewGatherer", 1, "repository: workspaceRepository"],
];

describe("every production construction of a workspace-repository reader names it", () => {
  it.each(TAKERS)("%s: %i construction(s) in src, each naming its repository", (name, constructions, dep) => {
    const sites = sitesOf(name, "new");
    expect(sites.map((s) => `${s.rel}:${s.line}`), `${name} is built ${constructions} time(s) in src (positive control: the parse found it)`).toHaveLength(constructions);
    for (const site of sites) expect(site.args, `${site.rel}:${site.line} new ${name}(...) names ${dep}`).toContain(dep);
  });

  it("the execution view's deps are built with the repository", () => {
    const sites = sitesOf("setExecutionDeps", "call").filter((s) => s.rel === "startup.ts");
    expect(sites).toHaveLength(1);
    expect(sites[0]!.args).toContain("repository: workspaceRepository");
  });

  it("the app builds the one repository it hands every reader, once", () => {
    const startup = files.find((f) => f.rel === "startup.ts")!.source.getFullText();
    expect(startup.match(/const workspaceRepository = createNodeWorkspaceRepository\(\);/g)).toHaveLength(1);
  });
});

/** The free functions that ask the repository: it is a required parameter (the compiler enforces that), and each production call names it. */
const FREE_READERS: Array<[name: string, calls: number]> = [
  ["excludeNewGeneratedFiles", 2],
  ["prepareProjectRigWorkspaces", 2],
  ["recreateProjectRigWorkspace", 1],
  ["restoreMissingGuidance", 1],
  ["codexGitAddDirResolverOf", 1],
];

describe("every production call of a free reader passes the repository", () => {
  it.each(FREE_READERS)("%s: %i call(s) in src, each naming a repository", (name, calls) => {
    const sites = sitesOf(name, "call");
    expect(sites.map((s) => `${s.rel}:${s.line}`), `${name} is called ${calls} time(s) in src (positive control)`).toHaveLength(calls);
    for (const site of sites) expect(site.args, `${site.rel}:${site.line} ${name}(...)`).toMatch(/epository/);
  });

  it("every production mergeManagedBlock onto a real file system carries the repository; the one on an in-memory file system is allowed to carry none", () => {
    const sites = sitesOf("mergeManagedBlock", "call");
    expect(sites.length, "positive control: five adapters and restore guidance call it").toBe(6);
    const inMemory = sites.filter((s) => s.args.includes('"(in memory)"'));
    expect(inMemory.map((s) => s.rel)).toEqual(["domain/restore-guidance.ts"]);
    for (const site of sites.filter((s) => !inMemory.includes(s))) expect(site.args, `${site.rel}:${site.line}`).toMatch(/repository/);
  });

  it("the workflow guidance's inputs carry the repository wherever the projector and the runtime build them", () => {
    const projector = files.find((f) => f.rel === "domain/workflow-projector.ts")!.source.getFullText();
    const runtime = files.find((f) => f.rel === "domain/workflow-runtime.ts")!.source.getFullText();
    const libraryUses = (text: string) => text.match(/library: this\.guidanceLibrary,/g)?.length ?? 0;
    expect(libraryUses(projector) + libraryUses(runtime), "positive control: the library is threaded at several sites").toBeGreaterThan(4);
    expect(projector.match(/library: this\.guidanceLibrary, repository: this\.workspaceRepository,/g)?.length).toBe(libraryUses(projector));
    expect(runtime.match(/library: this\.guidanceLibrary, repository: this\.workspaceRepository,/g)?.length).toBe(libraryUses(runtime));
  });
});

describe("a reader handed no repository is told so, never that there is no repository or no commit", () => {
  const r = UNAVAILABLE_WORKSPACE_REPOSITORY;
  const dir = "/no/such/dir";

  it.each([
    ["metadataPaths", () => r.metadataPaths(dir)],
    ["ignoresCase", () => r.ignoresCase(dir)],
    ["workTreeFiles", () => r.workTreeFiles(dir, ["a"], false)],
    ["ignoredAmong", () => r.ignoredAmong(dir, ["a"])],
    ["worktreePaths", () => r.worktreePaths(dir)],
  ])("%s throws WorkspaceRepositoryUnavailableError", (_name, ask) => {
    expect(ask).toThrow(WorkspaceRepositoryUnavailableError);
  });

  it.each([
    ["gitDirectories", () => r.gitDirectories(dir, 1000)],
    ["resolveCommit", () => r.resolveCommit(dir, "HEAD")],
    ["isRepository", () => r.isRepository(dir)],
    ["branchAndHead", () => r.branchAndHead(dir)],
  ])("%s rejects with WorkspaceRepositoryUnavailableError (never null, false or a branch)", async (_name, ask) => {
    await expect(ask()).rejects.toBeInstanceOf(WorkspaceRepositoryUnavailableError);
  });

  it("topLevel and ancestry answer the failed shape their contract names, never not_a_repository and never an ancestry verdict", async () => {
    expect(r.topLevel(dir)).toMatchObject({ kind: "failed" });
    expect(r.topLevel(dir).kind).not.toBe("not_a_repository");
    expect(await r.ancestry(dir, "a", "b")).toMatchObject({ kind: "failed" });
  });

  it("the review's reads answer the null or false their contract gives for 'git cannot answer'", () => {
    expect([r.tipShort(dir), r.findMergeCommit(dir, "s"), r.commitsBehindTip(dir, "c")]).toEqual([null, null, null]);
    expect(r.isOnTip(dir, "sha")).toBe(false);
  });

  it("positive control: the table covers every method of the port", () => {
    expect(Object.keys(r).sort()).toEqual(["ancestry", "branchAndHead", "commitsBehindTip", "findMergeCommit", "gitDirectories", "ignoredAmong", "ignoresCase", "isOnTip", "isRepository",
      "metadataPaths", "resolveCommit", "tipShort", "topLevel", "workTreeFiles", "worktreePaths"]);
  });
});
