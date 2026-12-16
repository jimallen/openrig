import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it, vi } from "vitest";

import { fingerprintFiles, walkTsFiles } from "./helpers/census-program-cache.js";
import { censusTimeout } from "./helpers/wait-timeout.js";
import { must } from "./helpers/must.js";
// workspaces-8or4: this census costs 19.6 s CPU run alone (85f6809fd, 2026-12-09, .workspaces/build-impl/evidence/8or4/table.md); its timeout is 10 x that (censusTimeout), not the 20 s default.
vi.setConfig({ testTimeout: censusTimeout(19_600) });

/**
 * workspaces-pocg.3 step 4a: the host's process table (domain/process-table.ts) is HANDED to every reader (a lister or a home resolver built from it in startup.ts and
 * carried on the app context); no reader finds it in a module. Three censuses over every file under src/, each a TypeScript parse (never a grep of prose), each with a
 * positive control: the population it filtered is counted, so a clean zero from a wrong filter reads differently from a true absence.
 */
const SRC = fileURLToPath(new URL("../src/", import.meta.url));

interface Site { rel: string; name: string; args: string; line: number }
interface ParsedSource { rel: string; source: ts.SourceFile }
interface ProcessTableSnapshot {
  fingerprint: string;
  files: ParsedSource[];
  index: Map<string, Site[]>;
}

const snapshotCache: Map<string, ProcessTableSnapshot> = new Map();

/** Parses and indexes `srcDir`, rebuilding automatically whenever any `.ts` file is added, removed, or edited. */
function snapshotOf(srcDir: string = SRC): ProcessTableSnapshot {
  const absFiles = walkTsFiles(srcDir);
  const fingerprint = fingerprintFiles(absFiles);
  const cached = snapshotCache.get(srcDir);
  if (cached && cached.fingerprint === fingerprint) return cached;

  const parsedFiles: ParsedSource[] = absFiles.map((abs) => ({
    rel: nodePath.relative(srcDir, abs).split("\\").join("/"),
    source: ts.createSourceFile(abs, readFileSync(abs, "utf8"), ts.ScriptTarget.Latest, false),
  }));
  const map: Map<string, Site[]> = new Map();
  for (const { rel, source } of parsedFiles) {
    const visit = (node: ts.Node): void => {
      if (ts.isNewExpression(node) || ts.isCallExpression(node)) {
        const kind = ts.isNewExpression(node) ? "new" : "call";
        const name = node.expression.getText(source).split(".").pop();
        if (name) {
          const key = `${kind}:${name}`;
          let list = map.get(key);
          if (!list) {
            list = [];
            map.set(key, list);
          }
          list.push({
            rel,
            name,
            args: (node.arguments ?? []).map((arg) => arg.getText(source)).join(", "),
            line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
          });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  const snapshot: ProcessTableSnapshot = { fingerprint, files: parsedFiles, index: map };
  snapshotCache.set(srcDir, snapshot);
  return snapshot;
}

/** Every `new <name>(...)` or `<name>(...)` (or `<x>.<name>(...)`) in srcDir, with its argument text. */
function sitesOf(name: string, kind: "new" | "call", srcDir: string = SRC): Site[] {
  return snapshotOf(srcDir).index.get(`${kind}:${name}`) ?? [];
}

describe("no module-level process-table state in src", () => {
  it("nothing installs, holds or reads a process table from a module", () => {
    const { files } = snapshotOf();
    expect(files.length, "positive control: the census parsed the daemon's source").toBeGreaterThan(500);
    const offenders: string[] = [];
    for (const { rel, source } of files) {
      const text = source.getFullText();
      if (/\binstall\w*ProcessTable\b|\binstalledProcessTable\b/.test(text)) offenders.push(`${rel}: an install/installed process-table accessor`);
      for (const statement of source.statements) {
        if (!ts.isVariableStatement(statement)) continue;
        if (statement.declarationList.flags & ts.NodeFlags.Const) continue;
        const declared = statement.declarationList.declarations.map((d) => d.getText(source)).join(" ");
        if (declared.includes('ProcessTable')) offenders.push(`${rel}: a module-level let/var holds ${declared.slice(0, 60)}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  it("the only module-level ProcessTable value is the honest unavailable one", () => {
    const table = must(snapshotOf().files.find((f) => f.rel === "domain/process-table.ts"));
    const exported = table.source.statements.filter(ts.isVariableStatement).flatMap((s) => s.declarationList.declarations)
      .filter((d) => d.type?.getText(table.source) === "ProcessTable").map((d) => d.name.getText(table.source));
    expect(exported).toEqual(["UNAVAILABLE_PROCESS_TABLE"]);
  });
});

/** Every class that reads the process table, the dependencies each construction in production must name, and how many constructions src holds (the positive control). */
const TABLE_TAKERS: [name: string, constructions: number, deps: string[]][] = [
  ["ClaudeCodeAdapter", 1, ["listProcesses"]],
  ["ClaudeResumeAdapter", 1, ["listProcesses"]],
  ["CodexResumeAdapter", 1, ["listProcesses"]],
  ["CodexRuntimeAdapter", 1, ["listProcesses", "resolveHomeDirByPid"]],
  ["RestoreOrchestrator", 1, ["listProcesses"]],
  ["SeatIdentityReconciler", 1, ["listProcesses"]],
  ["SeatAttentionReconciler", 1, ["listProcesses"]],
  ["SeatLifecycleService", 1, ["listProcesses", "resolveHomeDirByPid"]],
  ["StartupOrchestrator", 1, ["listProcesses"]],
  ["SessionTransport", 1, ["listProcesses"]],
  ["ResumeMetadataRefresher", 1, ["listProcesses", "listClaudeProcesses", "resolveHomeDirByPid"]],
  ["CodexThreadIdResolver", 4, ["resolveHomeDirByPid"]],
  ["ProcessCensus", 3, ["list"]],
  ["CodexInPlaceRestart", 1, ["listProcesses", "resolveHomeDirByPid"]],
  ["HostMemoryWatchService", 1, ["processTable"]],
  ["HostInotifyWatchService", 1, ["processTable"]],
];

describe("every production construction of a process-table reader names its dependency", () => {
  it("both startup composers carry the process lister", () => {
    const sites = sitesOf("composeStartupOrchestrator", "call");
    expect(sites.map((site) => site.rel).sort()).toEqual(["adapters/sqlite-restore-composition.ts", "startup.ts"]);
    for (const site of sites) expect(site.args).toContain("listProcesses");
  });
  it("both session-transport composers carry the process lister", () => {
    const sites = sitesOf("composeSessionTransport", "call");
    expect(sites.map((site) => site.rel).sort()).toEqual(["adapters/sqlite-lifecycle-a-composition.ts", "startup.ts"]);
    for (const site of sites) expect(site.args).toContain("listProcesses");
  });
  it.each(TABLE_TAKERS)("%s: %i construction(s) in src, each naming its dependency", (name, constructions, deps) => {
    const sites = sitesOf(name, "new");
    expect(sites.map((s) => `${s.rel}:${String(s.line)}`), `${name} is built ${String(constructions)} time(s) in src (positive control: the parse found it)`).toHaveLength(constructions);
    for (const site of sites) for (const dep of deps) expect(site.args, `${site.rel}:${String(site.line)} new ${name}(...) names ${dep}`).toContain(dep);
  });

  it("the restore check's two production callers hand its liveness probe the app's lister", () => {
    const sites = sitesOf("createRestoreCheckService", "call").filter((s) => s.rel.startsWith("routes/"));
    expect(sites.map((s) => s.rel).sort()).toEqual(["routes/restore-check.ts", "routes/rigs.ts"]);
    for (const site of sites) expect(site.args).toContain("listProcesses");
  });
});

describe("the app context carries the process-table readers the routes use", () => {
  const text = (rel: string) => must(snapshotOf().files.find((f) => f.rel === rel)).source.getFullText();

  it("startup builds the app's deps with the lister, the home resolver and the generation readers", () => {
    expect(text("startup.ts")).toMatch(/const deps: AppDeps = \{\s*hostEnvironment,\s*listProcesses: nativeListProcesses, resolveHomeDirByPid: resolveHomeByPid, generationCensus, generationThreadIds,/);
  });

  it.each(["listProcesses", "resolveHomeDirByPid", "generationCensus", "generationThreadIds"])("the app sets %s on every request context", (key) => {
    expect(text("server.ts")).toMatch(new RegExp(`c\\.set\\("${key}", deps\\.${key}\\);`));
  });

  it("restore's liveness gate and the restore check's probe both read an agent seat's program through a lister", () => {
    const probe = sitesOf("classifySessionLiveness", "call").filter((s) => s.rel === "adapters/restore-check-composition.ts");
    expect(probe).toHaveLength(1);
    expect(must(probe[0]).args).toContain("...(opts.listProcesses ? { listProcesses: opts.listProcesses } : {})");
    const gate = sitesOf("classifySessionLiveness", "call").filter((s) => s.rel === "domain/restore-orchestrator.ts");
    expect(gate).toHaveLength(1);
    expect(text("domain/restore-orchestrator.ts")).toContain("return { runtimeOfSession: (sessionName: string) => this.sessionRecords.runtimeOfSessionName(sessionName), ...(this.listProcesses ? { listProcesses: this.listProcesses } : {})");
  });
});

describe("one process table, so one scan gate, per host (workspaces-dd32)", () => {
  it("src builds the node process table exactly once, in startup.ts, and the gate only inside it", () => {
    expect(sitesOf("createNodeProcessTable", "call").map((s) => `${s.rel}(${s.args})`)).toEqual(["startup.ts()"]);
    expect(sitesOf("ProcessTableScanGate", "new").map((s) => s.rel)).toEqual(["adapters/node-process-table.ts"]);
  });

  it("the native inbox's two whole-table readers are built from that one table", () => {
    for (const name of ["nativeInboxListerOf", "foregroundGroupProgramsOf"]) {
      const sites = sitesOf(name, "call");
      expect(sites.map((s) => `${s.rel}(${s.args})`), `${name}: positive control, the parse found its production call`).toEqual(["startup.ts(processTable)"]);
    }
    const startup = must(snapshotOf().files.find((f) => f.rel === "startup.ts")).source.getFullText();
    expect(startup).toContain("const processTable = createNodeProcessTable();");
  });
});

/** The lineage readers that take a lister; each production call names `listProcesses` in its argument, or is allowed below with the reason it already carries one. */
const LINEAGE_READERS = [
  "observeClaudePaneProcess", "observeClaudePaneRuntime", "observeClaudePaneStartedAt", "observeClaudeDelivery", "observeClaudeResumeLaunch", "observeCodexPaneProcess",
  "verifyClaudePaneProcess", "verifyClaudePaneRuntime", "verifyCodexPaneProcess", "nativePaneOccupancy", "watchProcessTable", "classifyClaudePane",
];

/** file:name -> why the argument text does not itself spell `listProcesses` (a pass-through of an object that does). */
const PASS_THROUGH: Map<string, string> = new Map([
  ["adapters/claude-code-adapter.ts:observeClaudePaneProcess", "`observation`, the object built one line above with `listProcesses: this.listProcesses`"],
  ["domain/seat-attention-reconciler.ts:verifyClaudePaneRuntime", "`observation`, built from the same input as the pane lookup above it, which carries `listProcesses`"],
  ["domain/seat-attention-reconciler.ts:verifyClaudePaneProcess", "`{ ...observation, ... }`, the same pass-through object as the line above"],
  ["domain/resume-metadata-refresher.ts:observeClaudePaneRuntime", "`input`, the object built just above with `listProcesses: this.listClaudeProcesses` (wired in startup.ts)"],
]);

describe("every production call of a lineage reader carries a lister", () => {
  it.each(LINEAGE_READERS)("%s", (name) => {
    const sites = sitesOf(name, "call").filter((s) => !s.rel.endsWith("native-process-lineage.ts"));
    const bare = sites.filter((s) => !/listProcesses|ListProcesses/.test(s.args) && !PASS_THROUGH.has(`${s.rel}:${name}`));
    expect(bare.map((s) => `${s.rel}:${String(s.line)} ${name}(${s.args.slice(0, 70)})`)).toEqual([]);
  });

  it("positive control: the census saw the production call sites at all", () => {
    const total = LINEAGE_READERS.map((name) => sitesOf(name, "call").filter((s) => !s.rel.endsWith("native-process-lineage.ts")).length).reduce((a, b) => a + b, 0);
    expect(total).toBeGreaterThan(20);
  });

  it("workspaces-9bd48 F1 pin: invalidates the cached site index when a source file is added or edited", () => {
    const tmpDir = mkdtempSync(nodePath.join(os.tmpdir(), "process-table-wiring-cache-"));
    try {
      const seed = nodePath.join(tmpDir, "seed.ts");
      writeFileSync(seed, "export const x = 1;\n");
      expect(sitesOf("createNodeProcessTable", "call", tmpDir)).toEqual([]);

      const added = nodePath.join(tmpDir, "added.ts");
      writeFileSync(added, "export const p = createNodeProcessTable();\n");
      expect(sitesOf("createNodeProcessTable", "call", tmpDir).map((s) => s.rel)).toEqual(["added.ts"]);

      writeFileSync(added, "export const p = null;\n");
      expect(sitesOf("createNodeProcessTable", "call", tmpDir)).toEqual([]);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
