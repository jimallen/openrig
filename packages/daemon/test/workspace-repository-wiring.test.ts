import { readdirSync, readFileSync } from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { UNAVAILABLE_WORKSPACE_REPOSITORY, WorkspaceRepositoryUnavailableError } from "../src/domain/workspace-repository.js";
import { must } from "./helpers/must.js";

/**
 * workspaces-pocg.3 step 4b: the workspace repository (domain/workspace-repository.ts) is HANDED to every reader (startup.ts builds the node adapter and passes it down); no reader finds it
 * in a module. Censuses over every file under src/, each a TypeScript parse, each with a positive control (the population it filtered is counted); and a table that pins what a reader
 * handed none is told, so the fallback never answers "not a repository" for a question git was never asked.
 */
const SRC = fileURLToPath(new URL("../src/", import.meta.url));
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
  entry.isDirectory() ? walk(nodePath.join(dir, entry.name)) : entry.isFile() && entry.name.endsWith(".ts") ? [nodePath.join(dir, entry.name)] : []);
const files = walk(SRC).map((abs) => ({ rel: nodePath.relative(SRC, abs), source: ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, true) }));

interface Site { rel: string; line: number; node: ts.CallExpression | ts.NewExpression; source: ts.SourceFile }

/** Every `new <name>(...)` or `<name>(...)` (or `<x>.<name>(...)`) in src, as its syntax node. A census over nodes never reads a comment. */
function sitesOf(name: string, kind: "new" | "call"): Site[] {
  const found: Site[] = [];
  for (const { rel, source } of files) {
    const visit = (node: ts.Node): void => {
      if ((kind === "new" ? ts.isNewExpression(node) : ts.isCallExpression(node)) && (node as ts.CallExpression).expression.getText(source).split(".").pop() === name) {
        found.push({ rel, line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, node: node as ts.CallExpression | ts.NewExpression, source });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return found;
}

/** An expression that is no real value: `undefined`, `null`, or `void 0`. Passing one is passing nothing. */
const isNothing = (e: ts.Expression): boolean =>
  e.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(e) && e.text === "undefined") || ts.isVoidExpression(e);

/** Whether an expression is a real value that names the repository. Only a plain name qualifies: an identifier or property access whose text matches `name` (parentheses, `as` and `!` looked through);
 *  `a ?? b` when BOTH sides qualify; never `undefined`/`null`, never a conditional, `&&` or `||` (each can yield nothing while naming the repository), and never a call. */
function namesValue(e: ts.Expression, source: ts.SourceFile, name: RegExp): boolean {
  if (isNothing(e)) return false;
  if (ts.isParenthesizedExpression(e) || ts.isNonNullExpression(e) || ts.isAsExpression(e)) return namesValue(e.expression, source, name);
  if (ts.isBinaryExpression(e)) return e.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken && namesValue(e.left, source, name) && namesValue(e.right, source, name);
  if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) return name.test(e.getText(source));
  return false;
}

/** The object literal argument at `index`, or null. */
function optionsAt(site: Site, index: number): ts.ObjectLiteralExpression | null {
  const arg = site.node.arguments?.[index];
  return arg && ts.isObjectLiteralExpression(arg) ? arg : null;
}

/** The value of property `key` of an object literal, spreads and comments ignored: a shorthand property is its own identifier; a missing key is null. */
function propertyValue(obj: ts.ObjectLiteralExpression, key: string): ts.Expression | null {
  for (const p of obj.properties) {
    if (ts.isPropertyAssignment(p) && p.name.getText().replace(/["']/g, "") === key) return p.initializer;
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === key) return p.name;
  }
  return null;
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
        if (declared.includes('WorkspaceRepository')) offenders.push(`${rel}: a module-level let/var holds ${declared.slice(0, 60)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the only module-level WorkspaceRepository value is the honest unavailable one", () => {
    const port = must(files.find((f) => f.rel === "domain/workspace-repository.ts"));
    const values = port.source.statements.filter(ts.isVariableStatement).flatMap((s) => s.declarationList.declarations)
      .filter((d) => d.type?.getText(port.source) === "WorkspaceRepository").map((d) => d.name.getText(port.source));
    expect(values).toEqual(["UNAVAILABLE_WORKSPACE_REPOSITORY"]);
  });
});

/** Every class that reaches git through the workspace repository: how many constructions src holds, where its repository comes in (an options property, or a positional argument), and
 *  whether the TYPE requires it (then the compiler is the census; the row still checks the value is real). The optional ones have 30 to 160 constructions in tests, so they keep a
 *  default of UNAVAILABLE_WORKSPACE_REPOSITORY and this census is what proves production passes a real one. */
const TAKERS: [name: string, constructions: number, how: { prop: string } | { positional: number }, required: boolean][] = [
  ["ClaudeCodeAdapter", 1, { prop: "workspaceRepository" }, false],
  ["CodexRuntimeAdapter", 1, { prop: "workspaceRepository" }, false],
  ["PiRuntimeAdapter", 1, { prop: "workspaceRepository" }, false],
  ["AgyRuntimeAdapter", 1, { prop: "workspaceRepository" }, false],
  ["StubRuntimeAdapter", 1, { prop: "workspaceRepository" }, true],
  ["NodeLauncher", 1, { prop: "workspaceRepository" }, false],
  ["BootstrapOrchestrator", 1, { prop: "workspaceRepository" }, true],
  ["RestoreOrchestrator", 1, { prop: "workspaceRepository" }, false],
  ["WorkflowRuntime", 1, { prop: "workspaceRepository" }, false],
  ["WorkflowProjector", 1, { positional: 9 }, true],
  ["ReviewGatherer", 1, { prop: "repository" }, true],
];

describe("every production construction of a workspace-repository reader hands it a real repository", () => {
  it("startup supplies the real repository to the node launcher composition", () => {
    const sites = sitesOf("composeNodeLauncher", "call");
    expect(sites.map((site) => site.rel)).toEqual(["startup.ts"]);
    const options = optionsAt(must(sites[0]), 1);
    expect(options).not.toBeNull();
    const value = propertyValue(must(options), "workspaceRepository");
    expect(value).not.toBeNull();
    expect(namesValue(must(value), must(sites[0]).source, /^workspaceRepository$/)).toBe(true);
  });
  it("startup supplies the real repository to the bootstrap composition", () => {
    const sites = sitesOf("composeBootstrapOrchestrator", "call");
    expect(sites).toHaveLength(1);
    expect(must(sites[0]).rel).toBe("startup.ts");
    const options = optionsAt(must(sites[0]), 0);
    expect(options).not.toBeNull();
    const value = propertyValue(must(options), "workspaceRepository");
    expect(value).not.toBeNull();
    expect(namesValue(must(value), must(sites[0]).source, /^workspaceRepository$/)).toBe(true);
  });
  it("startup supplies the real repository to the workflow runtime composition (workspaces-pocg.9.52)", () => {
    const sites = sitesOf("composeWorkflowRuntime", "call");
    expect(sites).toHaveLength(1);
    expect(must(sites[0]).rel).toBe("startup.ts");
    const options = optionsAt(must(sites[0]), 0);
    expect(options).not.toBeNull();
    const value = propertyValue(must(options), "workspaceRepository");
    expect(value).not.toBeNull();
    expect(namesValue(must(value), must(sites[0]).source, /^workspaceRepository$/)).toBe(true);
  });
  it.each(TAKERS)("%s: %i construction(s) in src, each handing a real repository", (name, constructions, how) => {
    const sites = sitesOf(name, "new");
    expect(sites.map((s) => `${s.rel}:${String(s.line)}`), `${name} is built ${String(constructions)} time(s) in src (positive control: the parse found it)`).toHaveLength(constructions);
    for (const site of sites) {
      if ("prop" in how) {
        const options = optionsAt(site, 0);
        expect(options, `${site.rel}:${String(site.line)} new ${name}(...) takes an options object`).not.toBeNull();
        const value = propertyValue(must(options), how.prop);
        expect(value, `${site.rel}:${String(site.line)} new ${name}({ ${how.prop} }) is given the property`).not.toBeNull();
        expect(namesValue(must(value), site.source, /orkspaceRepository|^repository$/i), `${site.rel}:${String(site.line)} ${how.prop} is a real repository, not undefined or null`).toBe(true);
      } else {
        const arg = site.node.arguments?.[how.positional];
        expect(arg, `${site.rel}:${String(site.line)} new ${name}(...) has argument ${String(how.positional)}`).toBeDefined();
        expect(namesValue(must(arg), site.source, /orkspaceRepository/), `${site.rel}:${String(site.line)} argument ${String(how.positional)} is a real repository`).toBe(true);
      }
    }
  });

  it.each(TAKERS.filter(([, , , required]) => required))("%s requires it in its type: no question mark and no default, so omitting it does not compile", (name, _n, how) => {
    const dep = "prop" in how ? how.prop : "workspaceRepository";
    const owner = must(files.find(({ source }) => source.statements.some((st) => ts.isClassDeclaration(st) && st.name?.text === name)));
    const members: { questionToken?: ts.Node; initializer?: ts.Node }[] = [];
    const visit = (n: ts.Node): void => {
      if ((ts.isPropertySignature(n) || ts.isParameter(n) || ts.isPropertyDeclaration(n)) && n.name.getText(owner.source) === dep) members.push(n);
      ts.forEachChild(n, visit);
    };
    visit(owner.source);
    expect(members.length, `${name}: the file declares \`${dep}\` (positive control)`).toBeGreaterThan(0);
    for (const m of members) {
      expect(m.questionToken, `${name}: \`${dep}\` is not optional`).toBeUndefined();
      expect(m.initializer, `${name}: \`${dep}\` has no default`).toBeUndefined();
    }
  });

  it("the execution view's deps are built with a real repository", () => {
    const sites = sitesOf("setExecutionDeps", "call").filter((s) => s.rel === "startup.ts");
    expect(sites).toHaveLength(1);
    const options = optionsAt(must(sites[0]), 0);
    expect(options).not.toBeNull();
    const value = propertyValue(must(options), "repository");
    expect(value).not.toBeNull();
    expect(namesValue(must(value), must(sites[0]).source, /^workspaceRepository$/)).toBe(true);
  });

  it("the app builds the one repository it hands every reader, once", () => {
    const startup = must(files.find((f) => f.rel === "startup.ts"));
    const decls: string[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isVariableDeclaration(n) && n.name.getText(startup.source) === "workspaceRepository" && n.initializer?.getText(startup.source) === "createNodeWorkspaceRepository()") decls.push(n.getText(startup.source));
      ts.forEachChild(n, visit);
    };
    visit(startup.source);
    expect(decls).toHaveLength(1);
  });
});

/** The free functions that ask the repository: it is a required parameter (the compiler enforces that); each production call must hand a real value at its position (never undefined, never a comment). */
const FREE_READERS: [name: string, calls: number, position: number][] = [
  ["excludeNewGeneratedFiles", 2, 0],
  ["prepareProjectRigWorkspaces", 2, 0],
  ["recreateProjectRigWorkspace", 1, 0],
  ["restoreMissingGuidance", 1, 3],
  ["codexGitAddDirResolverOf", 1, 0],
];

describe("every production call of a free reader hands a real repository", () => {
  it.each(FREE_READERS)("%s: %i call(s) in src, each handing a real repository as argument %i", (name, calls, position) => {
    const sites = sitesOf(name, "call");
    expect(sites.map((s) => `${s.rel}:${String(s.line)}`), `${name} is called ${String(calls)} time(s) in src (positive control)`).toHaveLength(calls);
    for (const site of sites) {
      const arg = site.node.arguments?.[position];
      expect(arg, `${site.rel}:${String(site.line)} ${name}(...) has argument ${String(position)}`).toBeDefined();
      expect(namesValue(must(arg), site.source, /epository/i), `${site.rel}:${String(site.line)} ${name}(...) argument ${String(position)} is a real repository`).toBe(true);
    }
  });

  it("every production mergeManagedBlock onto a real file system carries the repository in its options; the one on an in-memory file system is allowed none", () => {
    const sites = sitesOf("mergeManagedBlock", "call");
    expect(sites.length, "positive control: six adapters and restore guidance call it").toBe(7);
    const inMemory = sites.filter((s) => s.node.arguments?.[1]?.getText(s.source) === '"(in memory)"');
    expect(inMemory.map((s) => s.rel)).toEqual(["domain/restore-guidance.ts"]);
    for (const site of sites.filter((s) => !inMemory.includes(s))) {
      const options = optionsAt(site, 4);
      expect(options, `${site.rel}:${String(site.line)} passes an options object`).not.toBeNull();
      const value = propertyValue(must(options), "repository");
      expect(value, `${site.rel}:${String(site.line)} options name repository`).not.toBeNull();
      expect(namesValue(must(value), site.source, /epository/i), `${site.rel}:${String(site.line)} the repository is a real value`).toBe(true);
    }
  });

  it("the workflow guidance's inputs carry the repository wherever the projector and the runtime build them: every object that names the library names the repository", () => {
    let libraryObjects = 0;
    const bad: string[] = [];
    for (const rel of ["domain/workflow/workflow-projector.ts", "domain/workflow/workflow-runtime.ts"]) {
      const { source } = must(files.find((f) => f.rel === rel));
      const visit = (n: ts.Node): void => {
        if (ts.isObjectLiteralExpression(n)) {
          const library = propertyValue(n, "library");
          if (library && library.getText(source) === "this.guidanceLibrary") {
            libraryObjects++;
            const repository = propertyValue(n, "repository");
            if (!repository || repository.getText(source) !== "this.workspaceRepository") bad.push(`${rel}:${String(source.getLineAndCharacterOfPosition(n.getStart(source)).line + 1)}`);
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(source);
    }
    expect(libraryObjects, "positive control: the library is threaded at several sites").toBeGreaterThan(4);
    expect(bad).toEqual([]);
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
