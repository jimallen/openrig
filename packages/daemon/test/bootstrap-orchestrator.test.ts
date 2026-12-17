import { systemClock } from "../src/adapters/system-clock.js";
import { nodeRequirementsProbe } from "../src/adapters/node-requirements-probe.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { bootstrapRunsOn } from "./helpers/bootstrap-runs.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { composeBootstrapOrchestrator } from "../src/adapters/sqlite-running-name-composition.js";
import { SqliteRunningNameFacts } from "../src/adapters/sqlite-running-name-facts.js";
import { SqliteRuntimeVerifications } from "../src/adapters/sqlite-runtime-verifications.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { getDaemonVersion } from "../src/adapters/node-daemon-version.js";
import { execFileSync } from "node:child_process";
import { hermeticGitEnv } from "./helpers/hermetic-git-env.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { BootstrapOrchestrator } from "../src/domain/bootstrap-orchestrator.js";
import { stubOf } from "./helpers/tmux-stub.js";

type BootstrapDeps = ConstructorParameters<typeof BootstrapOrchestrator>[0];
type PodInstantiatorArg = NonNullable<BootstrapDeps["podInstantiator"]>;
import { RigRepository } from "../src/domain/rig-repository.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import { BootstrapRepository } from "../src/domain/bootstrap-repository.js";
import { SqliteBootstrapRecords } from "../src/adapters/sqlite-bootstrap-records.js";
import { RuntimeVerifier } from "../src/domain/runtime-verifier.js";
import { HC_TESTED_VERSION } from "../src/adapters/hc-version.js";
import { HC_GENERATION, type HcHello } from "../src/adapters/hc-client.js";
import { RequirementsProbeRegistry } from "../src/domain/requirements-probe.js";
import { ExternalInstallPlanner } from "../src/domain/external-install-planner.js";
import { ExternalInstallExecutor } from "../src/domain/external-install-executor.js";
import { sqliteExternalInstallJournal } from "../src/adapters/sqlite-external-install-journal.js";
import { SqlitePackageRepository as PackageRepository } from "../src/adapters/sqlite-package-repository.js";
import { composePackageInstallService, type ComposedPackageInstallService, SqliteInstallRepository as InstallRepository } from "../src/adapters/sqlite-install-repository.js";
import { InstallEngine } from "../src/domain/install-engine.js";
import { InstallVerifier } from "../src/domain/install-verifier.js";
import type { ExecFn } from "../src/adapters/tmux.js";
import { ProbeTimeoutError, RUNTIME_PROBE_TIMEOUT_MS } from "../src/adapters/bounded-probe-exec.js";
import type { FsOps } from "../src/domain/bundle/package-resolver.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { setOffCommands, rigWords, closesCleanly } from "./helpers/shell-argv.js";
import { openSettingsStore } from "../src/adapters/node-settings-file.js";
import { UNJUDGED_CATALOG_ROOT } from "./helpers/catalog-root-trust.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import type { HostEnvironment } from "../src/domain/host-environment.js";
import { getOpenRigInstallRoot } from "../src/domain/cwd-resolution.js";
import { createNodePreflightExec } from "../src/adapters/node-preflight-exec.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteBundleInstallFacts } from "../src/adapters/sqlite-bundle-install-facts.js";
import { bundleIo, resolverIo } from "./helpers/bundle-io.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { parseInstant } from "../src/domain/time-values.js";
import { nodeRuntimeProbeExec } from "../src/adapters/node-runtime-probe-failure.js";
import { nodeBootstrapSpecFile } from "../src/adapters/node-bootstrap-spec-file.js";
import { must } from "./helpers/must.js";


/** The seat host bootstrap verifies is hc: `hc --version` on the PATH and a core that answers `hello` (injected, so no
 *  test reaches a real socket). */
const HC_VERSION_OUTPUT = `hc ${HC_TESTED_VERSION}`;
const hcHello = (): Promise<HcHello> => Promise.resolve({
  generation: HC_GENERATION, version: HC_TESTED_VERSION, core: { id: "c", name: "n" }, framed: false, methods: [], features: [],
});

const SIMPLE_SPEC_YAML = `
schema_version: 1
name: test-rig
version: "1.0"
nodes:
  - id: dev
    runtime: claude-code
edges: []
`.trim();

const SPEC_WITH_PACKAGES_YAML = `
schema_version: 1
name: test-rig
version: "1.0"
nodes:
  - id: dev
    runtime: claude-code
    package_refs:
      - ./test-pkg
edges: []
`.trim();

const VALID_MANIFEST_YAML = `
schema_version: 1
name: test-pkg
version: "1.0.0"
summary: A test package
compatibility:
  runtimes:
    - claude-code
exports:
  skills:
    - source: skills/helper
      name: helper
      supported_scopes:
        - project_shared
      default_scope: project_shared
`.trim();

function createMockExec(responses: Record<string, string | Error>): ExecFn {
  return vi.fn<ExecFn>((cmd: string) => {
    for (const [pattern, response] of Object.entries(responses)) {
      if (cmd.includes(pattern)) {
        if (response instanceof Error) {
          if ("code" in response && response.code === 1) Object.assign(response, { cmd, stderr: "" });
          return Promise.reject(response);
        }
        return Promise.resolve(response);
      }
    }
    return Promise.reject(new Error("command not found"));
  });
}

// Minimal mock RigInstantiator that returns success
function createMockInstantiator(): BootstrapDeps["rigInstantiator"] {
  type InstantiateOutcome = Awaited<ReturnType<BootstrapDeps["rigInstantiator"]["instantiate"]>>;
  return stubOf<BootstrapDeps["rigInstantiator"]>({
    instantiate() {
      return Promise.resolve(stubOf<InstantiateOutcome>({
        ok: true as const,
        result: { rigId: mintRigId("rig-1"), specName: "test-rig", specVersion: "1.0", nodes: [{ logicalId: mintLogicalId("dev"), status: "launched" as const }] },
      }));
    },
  });
}

describe("BootstrapOrchestrator", () => {
  let db: Database.Database;
  let tmpDir: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "bootstrap-"));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeSpec(yaml: string): string {
    const specPath = path.join(tmpDir, "rig.yaml");
    fs.writeFileSync(specPath, yaml);
    return specPath;
  }

  function writePkg(dir: string, manifestYaml: string, files?: Record<string, string>): void {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "package.yaml"), manifestYaml);
    if (files) {
      for (const [rel, content] of Object.entries(files)) {
        const full = path.join(dir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content);
      }
    }
  }

  function realFsOps(): FsOps {
    return {
      readFile: (p) => fs.readFileSync(p, "utf-8"),
      exists: (p) => fs.existsSync(p),
      listFiles: (dirPath) => {
        const results: string[] = [];
        function walk(dir: string, prefix: string) {
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (entry.isDirectory()) walk(path.join(dir, entry.name), path.join(prefix, entry.name));
            else results.push(prefix ? path.join(prefix, entry.name) : entry.name);
          }
        }
        walk(dirPath, "");
        return results;
      },
    };
  }

  function realEngineFsOps() {
    return {
      readFile: (p: string) => fs.readFileSync(p, "utf-8"),
      writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); },
      exists: (p: string) => fs.existsSync(p),
      mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
      copyFile: (s: string, d: string) => { fs.copyFileSync(s, d); },
      deleteFile: (p: string) => { fs.unlinkSync(p); },
    };
  }

  function buildOrchestrator(opts?: {
    exec?: ExecFn;
    instantiator?: BootstrapDeps["rigInstantiator"];
    podInstantiator?: { db: Database.Database; instantiate: (...args: Parameters<PodInstantiatorArg["instantiate"]>) => Promise<unknown>; deps?: Record<string, unknown>; catalogJudge?: PodInstantiatorArg["catalogJudge"] };
    bundleSourceResolver?: BootstrapDeps["bundleSourceResolver"] | undefined;
    host?: HostEnvironment;
    composedRigRepo?: ReturnType<typeof composeRigRepository>;
  }) {
    const exec = opts?.exec ?? createMockExec({
      "hc --version": HC_VERSION_OUTPUT,
      "claude --version": "claude 1.0.0",
      "codex --version": "codex 0.5.0",
      "command -v": "/usr/local/bin/tool",
      "brew install": "installed",
      "brew list": new Error("Error: No such keg"),
    });

    const bootstrapRepo = new BootstrapRepository(new SqliteBootstrapRecords(db));
    const runtimeVerifier = new RuntimeVerifier({ clock: systemClock, exec, verifications: new SqliteRuntimeVerifications(db), hcHello });
    const probeRegistry = new RequirementsProbeRegistry(nodeRequirementsProbe(exec), { platform: "darwin" });
    const installPlanner = new ExternalInstallPlanner({ platform: "darwin" });
    const installExecutor = new ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } });
    const packageRepo = new PackageRepository(db);
    const installRepo = new InstallRepository(db);
    const installEngine = new InstallEngine(installRepo, realEngineFsOps());
    const installVerifier = new InstallVerifier(installRepo, packageRepo, {
      readFile: (p) => fs.readFileSync(p, "utf-8"),
      exists: (p) => fs.existsSync(p),
    });
    const packageInstallService = composePackageInstallService({ packageRepo, installRepo, installEngine, installVerifier });
    const instantiator = opts?.instantiator ?? createMockInstantiator();

    return composeBootstrapOrchestrator({ composedRigRepo: opts?.composedRigRepo ?? composeRigRepository(db), bundleIo, daemonVersion: getDaemonVersion, workspaceRepository: createNodeWorkspaceRepository(), preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")), host: opts?.host ?? fixedHostEnvironment(), settings: openSettingsStore(),
      db, inventory: inventoryOver(db), bundleInstallFacts: new SqliteBundleInstallFacts(db, inventoryOver(db)),
      ...bootstrapRunsOn(bootstrapRepo),
      runtimeVerifier,
      probeRegistry,
      installPlanner,
      installExecutor,
      packageInstallService,
      rigInstantiator: instantiator,
      fsOps: realFsOps(),
      bundleSourceResolver: opts?.bundleSourceResolver ?? null,
      podInstantiator: opts?.podInstantiator ? stubOf<PodInstantiatorArg>({
        ...(opts.podInstantiator as Partial<PodInstantiatorArg>),
        ...(opts.podInstantiator.deps ? { runtimePorts: () => opts.podInstantiator?.deps as ReturnType<PodInstantiatorArg["runtimePorts"]> } : {}),
      }) : undefined,
    });
  }

  // workspaces-ilu0 N1: a legacy flat-node spec's cwd is expanded against the host the orchestrator was given. The host names a
  // folder inside the OpenRig installation (refused as a project workspace); the process names a harmless one.
  it("a legacy node's $VAR cwd is expanded from the host the orchestrator was given, not the process", async () => {
    vi.stubEnv("ILU0_N1_CWD", tmpDir);
    const host = fixedHostEnvironment({ environment: { ILU0_N1_CWD: getOpenRigInstallRoot() } });
    const orch = buildOrchestrator({ instantiator: createMockInstantiator(), host });
    const spec = `schema_version: 1\nname: test-rig\nversion: "1.0"\nnodes:\n  - id: dev\n    runtime: claude-code\n    cwd: $ILU0_N1_CWD/app\nedges: []\n`;
    const result = await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(spec) });
    expect(result.status).toBe("failed");
    expect(result.stages.find((s) => s.stage === "resolve_spec")?.detail).toMatchObject({ code: "invalid_cwd" });
  });

  // The verifier also accepts "tmux" and answers it as hc, so the stage detail cannot tell the two names apart. What
  // bootstrap ASKS for is what every spec is checked against first; a seat host asked for as "tmux" would be a request
  // for a host that no longer exists the day the verifier drops the alias.
  it("asks the runtime verifier for the seat host by its name, hc, before the runtimes the spec names", async () => {
    const verifyAll = vi.spyOn(RuntimeVerifier.prototype, "verifyAll");
    const orch = buildOrchestrator({ instantiator: createMockInstantiator() });
    const result = await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(SIMPLE_SPEC_YAML) });
    expect(result.status).toBe("completed");
    expect(verifyAll).toHaveBeenCalledTimes(1);
    expect(must(verifyAll.mock.calls[0])[0]).toEqual(["hc", "claude-code"]);
  });

  it.each([
    ["false", undefined, false], ["true", undefined, true],
    ["true", false, false], ["false", true, true],
  ] as const)("non-interruptive default %s / override %s reaches instantiation", async (operatorDefault, choice, expected) => {
    vi.stubEnv("OPENRIG_LAUNCH_NON_INTERRUPTIVE", operatorDefault);
    const instantiator = createMockInstantiator();
    const spy = vi.spyOn(instantiator, "instantiate");
    const orch = buildOrchestrator({ instantiator });
    const result = await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(SIMPLE_SPEC_YAML), nonInterruptive: choice });
    expect(result.status).toBe("completed");
    expect(spy).toHaveBeenCalledWith(expect.anything(), { nonInterruptive: expected });
    if (expected) expect(result.warnings.join("\n")).toContain("saved for this rig");
  });

  it.each([
    ["false", true, undefined, true], ["true", false, undefined, false],
    ["false", true, false, false], ["true", false, true, true],
    ["true", undefined, undefined, true], ["false", undefined, undefined, false],
  ] as const)("pod authored choice: machine %s / declared %s / request %s => %s", async (machine, declared, request, expected) => {
    vi.stubEnv("OPENRIG_LAUNCH_NON_INTERRUPTIVE", machine);
    const instantiate = vi.fn(() => Promise.resolve({ ok: true as const, result: { rigId: "choice-rig", specName: "choice", specVersion: "0.2", nodes: [] } }));
    const orch = buildOrchestrator({ podInstantiator: { db, instantiate } });
    const yaml = `version: "0.2"\nname: choice\n${declared === undefined ? "" : `non_interruptive: ${String(declared)}\n`}pods: [{id: dev, label: Dev, members: [{id: shell, agent_ref: "builtin:terminal", runtime: terminal, profile: none, cwd: .}], edges: []}]\nedges: []\n`;
    const result = await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(yaml), nonInterruptive: request });
    expect(result.status, JSON.stringify(result)).toBe("completed");
    expect(instantiate).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.objectContaining({ nonInterruptive: expected }));
  });

  // workspaces-o9o.3 review: when every seat fails, the pane tails ride the import_rig stage detail (response only) and
  // never `errors`, whose first entry routes/bootstrap.ts and routes/up.ts persist as bootstrap.failed.
  it("carries an all-failed instantiate's pane tails in the stage detail, not in errors (workspaces-o9o.3)", async () => {
    const tail = "PANE-TAIL-SENTINEL [oh-my-zsh] Would you like to update? [Y/n]";
    const instantiate = vi.fn(() => Promise.resolve({ ok: false as const, code: "instantiate_error" as const,
      message: "all node launches/startups failed — dev.shell: Readiness timeout after 30s — harness did not become interactive: x — pane tail not stored",
      paneTails: [{ logicalId: "dev.shell", paneTail: tail }] }));
    const orch = buildOrchestrator({ podInstantiator: { db, instantiate } });
    const yaml = `version: "0.2"\nname: tails\npods: [{id: dev, label: Dev, members: [{id: shell, agent_ref: "builtin:terminal", runtime: terminal, profile: none, cwd: .}], edges: []}]\nedges: []\n`;
    const result = await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(yaml) });
    expect(result.status).toBe("failed");
    expect(result.stages.find((s) => s.stage === "import_rig")?.detail).toMatchObject({ code: "instantiate_error", paneTails: [{ logicalId: "dev.shell", paneTail: tail }] });
    expect(JSON.stringify(result.errors)).not.toContain("PANE-TAIL-SENTINEL");
  });

  // workspaces-o9o.89: the same for an all-attention instantiate: the tails ride the import_rig stage detail (response
  // only), never errors or the attention nodes, and no stored row gains them.
  it("carries an all-attention instantiate's pane tails in the stage detail, never in errors or attentionNodes, and stores none (o9o.89)", async () => {
    const tail = "PANE-TAIL-SENTINEL-o9o89 $ claude | zsh: command not found";
    const instantiate = vi.fn(() => Promise.resolve({ ok: false as const, code: "attention_required" as const, rigId: "attention-rig",
      message: "1 node requires attention before becoming interactive. Inspect the affected sessions and reasons before choosing recovery.",
      attentionNodes: [{ logicalId: "dev.shell", sessionName: "dev-shell@tails", reason: "Startup requires attention" }],
      paneTails: [{ logicalId: "dev.shell", paneTail: tail }] }));
    const orch = buildOrchestrator({ podInstantiator: { db, instantiate } });
    const yaml = `version: "0.2"\nname: tails\npods: [{id: dev, label: Dev, members: [{id: shell, agent_ref: "builtin:terminal", runtime: terminal, profile: none, cwd: .}], edges: []}]\nedges: []\n`;
    const result = await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(yaml) });
    expect(result.status).toBe("partial");
    const detail = result.stages.find((s) => s.stage === "import_rig")?.detail as { paneTails?: unknown; attentionNodes?: unknown };
    expect(detail).toMatchObject({ code: "attention_required", paneTails: [{ logicalId: "dev.shell", paneTail: tail }] });
    expect(JSON.stringify(detail.attentionNodes)).not.toContain("PANE-TAIL-SENTINEL");
    expect(JSON.stringify(result.errors)).not.toContain("PANE-TAIL-SENTINEL");
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((t) => t.name);
    expect(tables.filter((t) => (db.prepare(`SELECT * FROM "${t}"`).all()).some((row) => JSON.stringify(row).includes("PANE-TAIL-SENTINEL")))).toEqual([]);
  });

  describe("project_rig", () => {
    const ownRig = (name: string, project: string) => {
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = repo.createRig(name);
      repo.addNode(rig.id, mintLogicalId("dev.shell"), { cwd: path.join(project, ".workspaces", "dev-shell") });
      return rig;
    };
    const projectSpec = (flag = "project_rig: true\n") => `version: "0.2"\nname: team\n${flag}pods: [{id: dev, label: Dev, members: [{id: shell, agent_ref: "builtin:terminal", runtime: terminal, profile: none, cwd: .}, {id: two, agent_ref: "builtin:terminal", runtime: terminal, profile: none, cwd: .}], edges: []}]\nedges: []\n`;

    it("launches into the --cwd project, named after it, one workspace folder per member", async () => {
      const instantiate = vi.fn<(yaml: string, root: string, opts?: { cwdOverride?: string | undefined }) => Promise<{ ok: true; result: { rigId: string; specName: string; specVersion: string; nodes: never[] } }>>(() => Promise.resolve({ ok: true as const, result: { rigId: "p-rig", specName: "eztrack", specVersion: "0.2", nodes: [] } }));
      const orch = buildOrchestrator({ podInstantiator: { db, instantiate } });
      const project = path.join(tmpDir, "eztrack");
      fs.mkdirSync(project);
      const result = await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(projectSpec()), cwdOverride: project });
      expect(result.status, JSON.stringify(result)).toBe("completed");
      const [yaml, , launchOpts] = must(instantiate.mock.calls[0]);
      expect(launchOpts?.cwdOverride).toBeUndefined();
      expect(yaml).toContain("name: eztrack");
      expect(yaml).toContain(`cwd: ${path.join(project, ".workspaces", "dev-shell")}`);
      expect(yaml).toContain(`cwd: ${path.join(project, ".workspaces", "dev-two")}`);
      expect(fs.statSync(path.join(project, ".workspaces", "dev-shell")).isDirectory()).toBe(true);
      expect(fs.statSync(path.join(project, ".workspaces", "dev-two")).isDirectory()).toBe(true);
    });

    it("stops and asks when the project already has a stopped rig, changing nothing", async () => {
      const project = path.join(tmpDir, "asked");
      fs.mkdirSync(project);
      ownRig("asked", project);
      const instantiate = vi.fn();
      const orch = buildOrchestrator({ podInstantiator: { db, instantiate } });
      const result = await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(projectSpec()), cwdOverride: project });
      expect(result.status).toBe("failed");
      expect(result.errors).toEqual([`This project already has a stopped rig named "asked". Resume it with 'rig up asked --existing'. Or start fresh (archives it): add '--on-existing fresh'.`]);
      // OF-287 nits: the command is set off, so a paste from it onward is exactly the command
      expect(setOffCommands(must(result.errors[0])).map(rigWords)).toEqual([["up", "asked", "--existing"]]);
      expect(closesCleanly(must(result.errors[0]), "rig up asked --existing")).toBe(true);
      expect(result.stages.find((s) => s.stage === "resolve_spec")?.detail).toMatchObject({ code: "project_rig_exists", rigName: "asked" });
      expect(instantiate).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(project, ".workspaces"))).toBe(false);
    });

    it("refuses to resume or replace a same-named stopped rig whose seats work in another folder", async () => {
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const other = repo.createRig("shared");
      repo.addNode(other.id, mintLogicalId("dev.shell"), { cwd: path.join(tmpDir, "elsewhere", "shared", ".workspaces", "dev-shell") });
      const instantiate = vi.fn();
      const orch = buildOrchestrator({ podInstantiator: { db, instantiate } });
      const project = path.join(tmpDir, "shared");
      fs.mkdirSync(project);
      for (const onExisting of [undefined, "fresh"] as const) {
        const result = await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(projectSpec()), cwdOverride: project, onExisting });
        expect(result.status).toBe("failed");
        expect(result.stages.find((s) => s.stage === "resolve_spec")?.detail).toMatchObject({ code: "project_rig_foreign", rigIds: [other.id] });
        expect(result.errors[0]).toContain(`rig archive ${other.id}`);
        // OF-287 nits: the command is set off and the sentence's full stop is not part of the id
        expect(setOffCommands(must(result.errors[0])).map(rigWords)).toEqual([["archive", other.id]]);
        expect(closesCleanly(must(result.errors[0]), `rig archive ${other.id}`)).toBe(true);
      }
      expect(instantiate).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(project, ".workspaces"))).toBe(false);
    });

    it.each([
      ["no seats", (): void => undefined],
      ["a seat with no folder", (repo: RigRepository, id: string) => { repo.addNode(mintRigId(id), mintLogicalId("dev.shell"), {}); }],
      ["a look-alike .workspaces-old folder", (repo: RigRepository, id: string, project: string) => { repo.addNode(mintRigId(id), mintLogicalId("dev.shell"), { cwd: path.join(project, ".workspaces-old", "dev-shell") }); }],
      ["one own seat and one elsewhere", (repo: RigRepository, id: string, project: string) => {
        repo.addNode(mintRigId(id), mintLogicalId("dev.shell"), { cwd: path.join(project, ".workspaces", "dev-shell") });
        repo.addNode(mintRigId(id), mintLogicalId("dev.two"), { cwd: path.join(tmpDir, "else", "dev-two") });
      }],
    ] as const)("treats a stopped rig with %s as not this project's", async (_label, seed) => {
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const project = path.join(tmpDir, "unknown");
      fs.mkdirSync(project, { recursive: true });
      const rig = repo.createRig("unknown");
      seed(repo, rig.id, project);
      const instantiate = vi.fn();
      const orch = buildOrchestrator({ podInstantiator: { db, instantiate } });
      for (const mode of ["apply", "plan"] as const) {
        const result = await orch.bootstrap({ mode, sourceRef: writeSpec(projectSpec()), cwdOverride: project, onExisting: "fresh" });
        expect(result.stages.find((s) => s.stage === "resolve_spec")?.detail, mode).toMatchObject({ code: "project_rig_foreign" });
      }
      expect(instantiate).not.toHaveBeenCalled();
    });

    it("project rig lookup uses the repository paired with the checked connection", async () => {
      const pair = composeRigRepository(db), other = composeRigRepository(db);
      const pairedRead = vi.spyOn(pair.repository, "findUnarchivedRigsByName");
      const otherRead = vi.spyOn(other.repository, "findUnarchivedRigsByName");
      const project = path.join(tmpDir, "paired-project");
      fs.mkdirSync(project);
      const orch = buildOrchestrator({ composedRigRepo: pair, podInstantiator: { db, instantiate: vi.fn() } });
      await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(projectSpec()), cwdOverride: project });
      expect(pairedRead).toHaveBeenCalled();
      expect(otherRead).not.toHaveBeenCalled();
    });

    it("asks about a stopped rig whose seats work in this project's .workspaces", async () => {
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const project = path.join(tmpDir, "mine");
      fs.mkdirSync(project);
      const own = repo.createRig("mine");
      repo.addNode(own.id, mintLogicalId("dev.shell"), { cwd: path.join(project, ".workspaces", "dev-shell") });
      const orch = buildOrchestrator({ podInstantiator: { db, instantiate: vi.fn() } });
      const result = await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(projectSpec()), cwdOverride: project });
      expect(result.stages.find((s) => s.stage === "resolve_spec")?.detail).toMatchObject({ code: "project_rig_exists", rigName: "mine" });
    });

    // OF-287 — rig-here's door (`rig up <spec> --cwd <project>`): a project rig whose every terminal is confirmed gone still has
    // sessions rows reading 'running'. It must meet the stopped-rig question (resume with --existing), not the instantiator's
    // rig_name_running refusal; and a rig with a seat the daemon cannot confirm gone must still reach that refusal.
    it.each([
      ["every terminal confirmed gone", "session_missing", "project_rig_exists"],
      ["its terminals could not be observed", "tmux_unavailable", undefined],
    ] as const)("a project rig with running rows and %s", async (_label, reason, expectedCode) => {
      const slug = `of287-${reason.replace("_", "-")}`;
      const project = path.join(tmpDir, slug);
      fs.mkdirSync(project);
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = repo.createRig(slug);
      const node = repo.addNode(rig.id, mintLogicalId("dev.shell"), { cwd: path.join(project, ".workspaces", "dev-shell") });
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'running', '2026-11-10 12:00:00')")
        .run(`s-${reason}`, node.id, "dev-shell@x");
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, terminal_address) VALUES (?, ?, 'hc', 'dev-shell@x', 't1')")
        .run(`b-${reason}`, node.id);
      new SeededSeatIdentityStore(db).upsert({
        nodeId: node.id, sessionName: "dev-shell@x", observedAt: parseInstant("2026-11-10T14:23:00.000Z"),
        verdict: reason === "session_missing" ? "pane_missing" : "tmux_unavailable",
        evidenceSource: reason === "session_missing" ? "tmux_session" : null, reason,
        evidence: { registeredPane: "t1", observedPid: null, observedCommand: null, matchedLayer: null },
      });
      const instantiate = vi.fn(() => Promise.resolve({ ok: false as const, code: "rig_name_running" as const, message: "running", runningRig: { id: rig.id, name: slug, runningSessionCount: 1 } }));
      const orch = buildOrchestrator({ podInstantiator: { db, instantiate } });
      const result = await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(projectSpec()), cwdOverride: project });
      if (expectedCode) {
        expect(result.stages.find((s) => s.stage === "resolve_spec")?.detail).toMatchObject({ code: expectedCode });
        expect(result.errors).toEqual([`This project already has a stopped rig named "${slug}". Resume it with 'rig up ${slug} --existing'. Or start fresh (archives it): add '--on-existing fresh'.`]);
        expect(instantiate).not.toHaveBeenCalled();
      } else {
        expect(result.stages.find((s) => s.stage === "resolve_spec")?.detail).not.toMatchObject({ code: "project_rig_exists" });
        expect(instantiate).toHaveBeenCalled();
      }
    });

    it("--on-existing fresh over a project rig whose terminals are all gone tells the instantiator the replacement is chosen", async () => {
      const project = path.join(tmpDir, "of287-fresh");
      fs.mkdirSync(project);
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = repo.createRig("of287-fresh");
      const node = repo.addNode(rig.id, mintLogicalId("dev.shell"), { cwd: path.join(project, ".workspaces", "dev-shell") });
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('s-f', ?, 'dev-shell@x', 'running', '2026-11-10 12:00:00')").run(node.id);
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, terminal_address) VALUES ('b-f', ?, 'hc', 'dev-shell@x', 't1')").run(node.id);
      new SeededSeatIdentityStore(db).upsert({
        nodeId: node.id, sessionName: "dev-shell@x", observedAt: parseInstant("2026-11-10T14:23:00.000Z"), verdict: "pane_missing", evidenceSource: "tmux_session",
        reason: "session_missing", evidence: { registeredPane: "t1", observedPid: null, observedCommand: null, matchedLayer: null },
      });
      const instantiate = vi.fn(() => Promise.resolve({ ok: true as const, result: { rigId: "f-rig", specName: "of287-fresh", specVersion: "0.2", nodes: [] } }));
      const orch = buildOrchestrator({ podInstantiator: { db, instantiate } });
      await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(projectSpec()), cwdOverride: project, onExisting: "fresh" });
      expect(instantiate).toHaveBeenCalledWith(expect.any(String), expect.any(String), expect.objectContaining({ replaceGoneGeneration: true }));
    });

    it("a lease held on a gone project rig's seat keeps it RUNNING on the project path: no resume question, the instantiator's guard answers", async () => {
      const project = path.join(tmpDir, "of287-leased");
      fs.mkdirSync(project);
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const rig = repo.createRig("of287-leased");
      const node = repo.addNode(rig.id, mintLogicalId("dev.shell"), { cwd: path.join(project, ".workspaces", "dev-shell") });
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('s-l', ?, 'dev-shell@x', 'running', '2026-11-10 12:00:00')").run(node.id);
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, terminal_address) VALUES ('b-l', ?, 'hc', 'dev-shell@x', 't1')").run(node.id);
      new SeededSeatIdentityStore(db).upsert({
        nodeId: node.id, sessionName: "dev-shell@x", observedAt: parseInstant("2026-11-10T14:23:00.000Z"), verdict: "pane_missing", evidenceSource: "tmux_session",
        reason: "session_missing", evidence: { registeredPane: "t1", observedPid: null, observedCommand: null, matchedLayer: null },
      });
      const instantiate = vi.fn(() => Promise.resolve({ ok: false as const, code: "rig_name_running" as const, message: "running", runningRig: { id: rig.id, name: "of287-leased", runningSessionCount: 1 } }));
      const deps = { tmuxAdapter: { deliveryGuard: { lifecycleHeld: (id: string) => id === node.id } } };
      const orch = buildOrchestrator({ podInstantiator: { db, instantiate, deps } });
      const result = await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(projectSpec()), cwdOverride: project });
      expect(result.stages.find((s) => s.stage === "resolve_spec")?.detail).not.toMatchObject({ code: "project_rig_exists" });
      expect(instantiate).toHaveBeenCalled();
    });

    it("without --on-existing fresh the instantiator is not told a replacement was chosen", async () => {
      const project = path.join(tmpDir, "of287-plain");
      fs.mkdirSync(project);
      const instantiate = vi.fn<(_yaml: string, _root: string, _launch?: Record<string, unknown>) => Promise<{ ok: true; result: { rigId: string; specName: string; specVersion: string; nodes: never[] } }>>(() => Promise.resolve({ ok: true as const, result: { rigId: "p2", specName: "of287-plain", specVersion: "0.2", nodes: [] } }));
      const orch = buildOrchestrator({ podInstantiator: { db, instantiate } });
      await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(projectSpec()), cwdOverride: project });
      expect(instantiate).toHaveBeenCalled();
      expect(must(instantiate.mock.calls[0])[2]).not.toHaveProperty("replaceGoneGeneration");
    });

    it("plan mode warns that the launch will ask, and does not fail on it", async () => {
      const project = path.join(tmpDir, "plannedask");
      fs.mkdirSync(project);
      ownRig("plannedask", project);
      const orch = buildOrchestrator({ podInstantiator: { db, instantiate: vi.fn() } });
      const result = await orch.bootstrap({ mode: "plan", sourceRef: writeSpec(projectSpec()), cwdOverride: project });
      expect(result.stages.find((s) => s.stage === "resolve_spec")?.detail).not.toMatchObject({ code: "project_rig_exists" });
      expect(result.warnings).toContain('A stopped rig named "plannedask" exists for this project; the launch will ask whether to resume it or start fresh.');
    });

    it("onExisting fresh launches past a stopped rig of the project's name", async () => {
      const project = path.join(tmpDir, "again");
      fs.mkdirSync(project);
      ownRig("again", project);
      const instantiate = vi.fn(() => Promise.resolve({ ok: true as const, result: { rigId: "a-rig", specName: "again", specVersion: "0.2", nodes: [] } }));
      const orch = buildOrchestrator({ podInstantiator: { db, instantiate } });
      const result = await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(projectSpec()), cwdOverride: project, onExisting: "fresh" });
      expect(result.status, JSON.stringify(result)).toBe("completed");
      expect(instantiate).toHaveBeenCalledTimes(1);
    });

    it("refuses a project rig launched without --cwd, before anything is created", async () => {
      const instantiate = vi.fn();
      const orch = buildOrchestrator({ podInstantiator: { db, instantiate } });
      for (const mode of ["apply", "plan"] as const) {
        const result = await orch.bootstrap({ mode, sourceRef: writeSpec(projectSpec()) });
        expect(result.status).toBe("failed");
        expect(result.errors).toEqual(["team is a project rig: launch it into a project with --cwd <project folder>."]);
      }
      expect(instantiate).not.toHaveBeenCalled();
    });

    it("plan mode plans the project rig but creates no workspace folders", async () => {
      const orch = buildOrchestrator({ podInstantiator: { db, instantiate: vi.fn() } });
      const project = path.join(tmpDir, "planned");
      fs.mkdirSync(project);
      const result = await orch.bootstrap({ mode: "plan", sourceRef: writeSpec(projectSpec()), cwdOverride: project });
      // Positive control: the plan resolved the project-rig spec (named after the project).
      expect(result.stages.find((s) => s.stage === "resolve_spec")?.detail).toMatchObject({ specName: "planned" });
      expect(fs.existsSync(path.join(project, ".workspaces"))).toBe(false);
    });

    it("OF-63: plan mode does not call a project rig's own not-yet-created workspace folders missing, but does for an ordinary spec's missing --cwd", async () => {
      const fsOps = { readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p), realpath: (p: string) => fs.realpathSync(p), readPersonaFile: (p: string) => fs.readFileSync(p, "utf-8") };
      const orch = buildOrchestrator({ podInstantiator: { db, instantiate: vi.fn(), deps: { fsOps }, catalogJudge: () => stubOf<ReturnType<PodInstantiatorArg["catalogJudge"]>>({ catalogTreeReads: NODE_CATALOG_TREE_READS }) } });
      const project = path.join(tmpDir, "plan-cwd-project");
      fs.mkdirSync(project);
      const preflightErrors = (r: Awaited<ReturnType<typeof orch.bootstrap>>) =>
        ((r.stages.find((s) => s.stage === "preflight")?.detail as { errors?: string[] } | undefined)?.errors) ?? ["<no preflight stage>"];
      const projectPlan = await orch.bootstrap({ mode: "plan", sourceRef: writeSpec(projectSpec()), cwdOverride: project });
      // Positive control: the preflight stage ran and passed, so the empty "does not exist" list below is not an absent stage.
      expect(projectPlan.stages.find((s) => s.stage === "preflight")?.status, JSON.stringify(projectPlan.stages)).toBe("ok");
      expect(preflightErrors(projectPlan).filter((e) => e.includes("does not exist"))).toEqual([]);
      expect(fs.existsSync(path.join(project, ".workspaces"))).toBe(false);
      // Negative control: the same plan for an ordinary spec pointed at a --cwd that does not exist is refused.
      const missing = path.join(tmpDir, "no-such-project");
      const ordinaryPlan = await orch.bootstrap({ mode: "plan", sourceRef: writeSpec(projectSpec("")), cwdOverride: missing });
      expect(preflightErrors(ordinaryPlan).some((e) => e.includes("does not exist") && e.includes(missing))).toBe(true);
    });

    it("an ordinary spec keeps --cwd for every member", async () => {
      const instantiate = vi.fn<(yaml: string, root: string, opts?: { cwdOverride?: string | undefined }) => Promise<{ ok: true; result: { rigId: string; specName: string; specVersion: string; nodes: never[] } }>>(() => Promise.resolve({ ok: true as const, result: { rigId: "o-rig", specName: "team", specVersion: "0.2", nodes: [] } }));
      const orch = buildOrchestrator({ podInstantiator: { db, instantiate } });
      const project = path.join(tmpDir, "plain");
      fs.mkdirSync(project);
      const result = await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(projectSpec("")), cwdOverride: project });
      expect(result.status, JSON.stringify(result)).toBe("completed");
      const [yaml, , launchOpts] = must(instantiate.mock.calls[0]);
      expect(launchOpts?.cwdOverride).toBe(project);
      expect(yaml).toContain("name: team");
      expect(fs.existsSync(path.join(project, ".workspaces"))).toBe(false);
    });
  });

  // project_rig is a pod-format key, projected only by `rig up --cwd` on a pod spec. A flat (legacy) spec
  // carrying it used to launch unprojected through every orchestrator legacy branch (rig up <file>, MCP rig_up
  // via /api/up, and the v1 .rigbundle branch); plan mode reported "planned" with no error.
  describe("flat spec with project_rig", () => {
    const FLAT_PROJECT_RIG = SIMPLE_SPEC_YAML.replace("name: test-rig\n", "name: test-rig\nproject_rig: true\n");
    const flatOrchestrator = (rigBundleSpecPath?: string) => {
      const instantiator = createMockInstantiator();
      const instantiate = vi.spyOn(instantiator, "instantiate");
      const bundleSourceResolver = rigBundleSpecPath
        ? stubOf<NonNullable<BootstrapDeps["bundleSourceResolver"]>>({
          // v1 bundle branch: the manifest peek fails on a non-archive and falls through to the legacy resolver.
          resolve: () => Promise.resolve(stubOf<Awaited<ReturnType<NonNullable<BootstrapDeps["bundleSourceResolver"]>["resolve"]>>>({
            specPath: rigBundleSpecPath,
            tempDir: path.dirname(rigBundleSpecPath),
            packageRefMap: {},
            manifest: stubOf<Awaited<ReturnType<NonNullable<BootstrapDeps["bundleSourceResolver"]>["resolve"]>>["manifest"]>({}),
          })),
          cleanup: () => { return; },
        })
        : undefined;
      const orch = buildOrchestrator({ instantiator, bundleSourceResolver });
      return { orch, instantiate };
    };

    it.each(["apply", "plan"] as const)("rig up <flat file> (%s) is refused, pointing to the pod format, and launches nothing", async (mode) => {
      const project = path.join(tmpDir, "flatproj");
      fs.mkdirSync(project);
      const { orch, instantiate } = flatOrchestrator();
      const result = await orch.bootstrap({ mode, sourceRef: writeSpec(FLAT_PROJECT_RIG), cwdOverride: project });
      expect(result.status).toBe("failed");
      expect(result.errors.join("\n")).toMatch(/project_rig.*pod/);
      expect(result.stages.find((s) => s.stage === "resolve_spec")?.detail).toMatchObject({ code: "project_rig" });
      expect(instantiate).not.toHaveBeenCalled();
    });

    it.each(["apply", "plan"] as const)("the v1 .rigbundle branch (%s) refuses it too and launches nothing", async (mode) => {
      const { orch, instantiate } = flatOrchestrator(writeSpec(FLAT_PROJECT_RIG));
      const result = await orch.bootstrap({ mode, sourceRef: path.join(tmpDir, "not-a-bundle.rigbundle"), sourceKind: "rig_bundle" });
      expect(result.status).toBe("failed");
      expect(result.errors.join("\n")).toMatch(/project_rig.*pod/);
      expect(result.stages.find((s) => s.stage === "resolve_spec")?.detail).toMatchObject({ code: "project_rig" });
      expect(instantiate).not.toHaveBeenCalled();
    });

    it("an invalid flat spec with project_rig reports its validation errors first, as import does", async () => {
      const invalid = FLAT_PROJECT_RIG.replace("runtime: claude-code", "runtime: not-a-runtime");
      const { orch, instantiate } = flatOrchestrator();
      const result = await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(invalid) });
      expect(result.status).toBe("failed");
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.errors.join("\n")).not.toMatch(/project_rig/);
      expect(instantiate).not.toHaveBeenCalled();
    });

    it.each([["no flag", ""], ["project_rig: false", "project_rig: false\n"]])("a flat spec with %s still launches (control)", async (_label, flag) => {
      const { orch, instantiate } = flatOrchestrator();
      const result = await orch.bootstrap({ mode: "apply", sourceRef: writeSpec(SIMPLE_SPEC_YAML.replace("name: test-rig\n", `name: test-rig\n${flag}`)) });
      expect(result.status, JSON.stringify(result)).toBe("completed");
      expect(instantiate).toHaveBeenCalledTimes(1);
    });
  });

  // T1: Plan mode returns plan, 0 bootstrap_actions rows
  it("plan mode returns plan with zero bootstrap_actions rows", async () => {
    const specPath = writeSpec(SIMPLE_SPEC_YAML);
    const orch = buildOrchestrator();

    const result = await orch.bootstrap({ mode: "plan", sourceRef: specPath });

    expect(result.status).toBe("planned");
    expect(result.stages.length).toBeGreaterThan(0);

    const actions = db.prepare("SELECT * FROM bootstrap_actions WHERE bootstrap_id = ?")
      .all(result.runId) as { action_kind: string }[];
    expect(actions).toHaveLength(0);
  });

  it("pod-aware plan resolves selector-only skills from the configured catalog", async () => {
    const catalog = path.join(tmpDir, "managed-skills");
    const project = path.join(tmpDir, "project");
    fs.mkdirSync(path.join(tmpDir, "agents", "impl"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "agents", "shared"), { recursive: true });
    fs.mkdirSync(path.join(catalog, "topology-skill"), { recursive: true });
    fs.mkdirSync(project, { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "agents", "impl", "agent.yaml"), `name: impl
version: "1.0.0"
imports:
  - ref: local:../shared
resources:
  skills: []
profiles:
  default:
    uses:
      skills: [topology-skill]
`);
    fs.writeFileSync(
      path.join(tmpDir, "agents", "shared", "agent.yaml"),
      "name: shared\nversion: \"1.0.0\"\nresources:\n  skills: []\nprofiles: {}\n",
    );
    fs.writeFileSync(path.join(catalog, "catalog.yaml"), "schema: openrig.skill-catalog/v1\nsystem: []\n");
    fs.writeFileSync(
      path.join(catalog, "topology-skill", "SKILL.md"),
      "---\nname: topology-skill\ndescription: Use when testing bootstrap plan catalog resolution.\n---\n\n# Topology skill\n",
    );
    const gitEnv = hermeticGitEnv();
    execFileSync("git", ["-C", catalog, "init", "-q"], { env: gitEnv });
    execFileSync("git", ["-C", catalog, "config", "user.email", "test@openrig.invalid"], { env: gitEnv });
    execFileSync("git", ["-C", catalog, "config", "user.name", "OpenRig Test"], { env: gitEnv });
    execFileSync("git", ["-C", catalog, "add", "."], { env: gitEnv });
    execFileSync("git", ["-C", catalog, "commit", "-qm", "fixture"], { env: gitEnv });

    const specPath = writeSpec(`version: "0.2"
name: selector-plan-rig
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: local:agents/impl
        profile: default
        runtime: codex
        cwd: ${JSON.stringify(project)}
    edges: []
edges: []
`);
    const resolveSkillsRoot = vi.fn(() => catalog);
    const podInstantiator = {
      db,
      deps: { fsOps: realFsOps() },
      resolveSkillsRoot,
      catalogJudge: () => ({ catalogPathJudgeIo: UNJUDGED_CATALOG_ROOT, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS }),
      instantiate: vi.fn(),
    };
    const orch = buildOrchestrator({ podInstantiator });

    const result = await orch.bootstrap({ mode: "plan", sourceRef: specPath, sourceKind: "rig_spec" });

    expect(result.status, JSON.stringify(result.errors)).toBe("planned");
    expect(result.stages.find((stage) => stage.stage === "preflight")?.status).toBe("ok");
    expect(resolveSkillsRoot).toHaveBeenCalledOnce();
  });

  // T2: Apply --yes executes all stages
  it("apply --yes executes all stages and completes", async () => {
    const specPath = writeSpec(SIMPLE_SPEC_YAML);
    const orch = buildOrchestrator();

    const result = await orch.bootstrap({ mode: "apply", sourceRef: specPath, autoApprove: true });

    expect(result.status).toBe("completed");
    expect(result.rigId).toBeTruthy();
    expect(result.stages.some((s) => s.stage === "resolve_spec")).toBe(true);
    expect(result.stages.some((s) => s.stage === "import_rig")).toBe(true);
  });

  // T3: Runtime not_found -> blocked
  it("missing required runtime blocks apply", async () => {
    const specPath = writeSpec(SIMPLE_SPEC_YAML);
    const exec = createMockExec({}); // All commands fail
    const orch = buildOrchestrator({ exec });

    const result = await orch.bootstrap({ mode: "apply", sourceRef: specPath, autoApprove: true });

    expect(result.status).toBe("failed");
    expect(result.errors.some((e) => e.includes("not found"))).toBe(true);
  });

  it("a runtime whose probe didn't answer within its bound is reported as that, not as not found", async () => {
    const exec = createMockExec({
      "hc --version": HC_VERSION_OUTPUT,
      "claude --version": new ProbeTimeoutError("claude --version", RUNTIME_PROBE_TIMEOUT_MS),
    });
    const result = await buildOrchestrator({ exec }).bootstrap({ mode: "apply", sourceRef: writeSpec(SIMPLE_SPEC_YAML), autoApprove: true });
    expect(result.status).toBe("failed");
    expect(result.errors).toEqual(["Required runtime claude-code could not be verified: claude --version did not answer within 30 s; the probe was ended"]);
    expect(result.stages.find((s) => s.stage === "verify_runtimes")).toMatchObject({ status: "blocked", detail: { blocked: ["claude-code"] } });
  });

  it("missing and unverifiable runtimes are named separately in one summary", async () => {
    const exec = createMockExec({
      "hc --version": HC_VERSION_OUTPUT,
      "claude --version": new ProbeTimeoutError("claude --version", RUNTIME_PROBE_TIMEOUT_MS),
    });
    const spec = SIMPLE_SPEC_YAML.replace("edges: []", "  - id: helper\n    runtime: codex\nedges: []");
    const result = await buildOrchestrator({ exec }).bootstrap({ mode: "apply", sourceRef: writeSpec(spec), autoApprove: true });
    expect(result.status).toBe("failed");
    expect(result.errors).toEqual([
      "Required runtimes not found: codex",
      "Required runtime claude-code could not be verified: claude --version did not answer within 30 s; the probe was ended",
    ]);
  });

  // T4: Missing requirement in plan
  it("missing requirement appears in plan stage", async () => {
    const pkgDir = path.join(tmpDir, "test-pkg");
    const manifestWithReqs = `
schema_version: 1
name: test-pkg
version: "1.0.0"
summary: Test
compatibility:
  runtimes:
    - claude-code
exports:
  skills:
    - source: skills/h
      name: h
      supported_scopes: [project_shared]
      default_scope: project_shared
requirements:
  cli_tools:
    - name: missing-tool
`.trim();
    writePkg(pkgDir, manifestWithReqs, { "skills/h/SKILL.md": "# H" });

    const specYaml = `
schema_version: 1
name: test-rig
version: "1.0"
nodes:
  - id: dev
    runtime: claude-code
    package_refs:
      - ./test-pkg
edges: []
`.trim();
    const specPath = writeSpec(specYaml);

    const exec = createMockExec({
      "hc --version": HC_VERSION_OUTPUT,
      "claude --version": "claude 1.0.0",
      "'missing-tool'": Object.assign(new Error("not found"), { code: 1 }),
    });
    const orch = buildOrchestrator({ exec });

    const result = await orch.bootstrap({ mode: "plan", sourceRef: specPath });

    expect(result.status).toBe("planned");
    const planStage = result.stages.find((s) => s.stage === "build_install_plan");
    expect(planStage).toBeDefined();
  });

  // T6: Package install uses Phase 4 engine
  it("package install links to bootstrap via bootstrap_id", async () => {
    const pkgDir = path.join(tmpDir, "test-pkg");
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": "# Helper" });

    const specYaml = SPEC_WITH_PACKAGES_YAML;
    const specPath = writeSpec(specYaml);
    const orch = buildOrchestrator();

    const result = await orch.bootstrap({ mode: "apply", sourceRef: specPath, autoApprove: true });

    expect(result.status).toBe("completed");

    // Check package_installs has bootstrap_id set
    const installs = db.prepare("SELECT * FROM package_installs WHERE bootstrap_id = ?")
      .all(result.runId) as { id: string; bootstrap_id: string }[];
    expect(installs.length).toBeGreaterThan(0);
    expect(must(installs[0]).bootstrap_id).toBe(result.runId);
  });

  // T9: Bootstrap run status transitions
  it("bootstrap run persisted with correct status", async () => {
    const specPath = writeSpec(SIMPLE_SPEC_YAML);
    const orch = buildOrchestrator();

    const result = await orch.bootstrap({ mode: "apply", sourceRef: specPath, autoApprove: true });

    const run = db.prepare("SELECT * FROM bootstrap_runs WHERE id = ?")
      .get(result.runId) as { status: string; rig_id: string | null };
    expect(run.status).toBe("completed");
    expect(run.rig_id).toBeTruthy();
  });

  // T12: manual_only blocks apply
  it("manual_only requirements block apply", async () => {
    const pkgDir = path.join(tmpDir, "test-pkg");
    const manifestWithSysPkg = `
schema_version: 1
name: test-pkg
version: "1.0.0"
summary: Test
compatibility:
  runtimes:
    - claude-code
exports:
  skills:
    - source: skills/h
      name: h
      supported_scopes: [project_shared]
      default_scope: project_shared
requirements:
  system_packages:
    - name: libssl
`.trim();
    writePkg(pkgDir, manifestWithSysPkg, { "skills/h/SKILL.md": "# H" });

    const specYaml = SPEC_WITH_PACKAGES_YAML;
    const specPath = writeSpec(specYaml);

    // Non-darwin platform so system_packages -> unsupported -> manual_only
    const exec = createMockExec({
      "hc --version": HC_VERSION_OUTPUT,
      "claude --version": "claude 1.0.0",
      "command -v": "/usr/bin/tool",
    });
    const bootstrapRepo = new BootstrapRepository(new SqliteBootstrapRecords(db));
    const runtimeVerifier = new RuntimeVerifier({ clock: systemClock, exec, verifications: new SqliteRuntimeVerifications(db), hcHello });
    const probeRegistry = new RequirementsProbeRegistry(nodeRequirementsProbe(exec), { platform: "linux" });
    const installPlanner = new ExternalInstallPlanner({ platform: "linux" });
    const installExecutor = new ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } });
    const packageRepo = new PackageRepository(db);
    const installRepo = new InstallRepository(db);
    const installEngine = new InstallEngine(installRepo, realEngineFsOps());
    const installVerifier = new InstallVerifier(installRepo, packageRepo, {
      readFile: (p) => fs.readFileSync(p, "utf-8"),
      exists: (p) => fs.existsSync(p),
    });
    const packageInstallService = composePackageInstallService({ packageRepo, installRepo, installEngine, installVerifier });

    const orch = new BootstrapOrchestrator({ specFile: nodeBootstrapSpecFile, projectRigFiles: nodeProjectRigFiles,  runningNameFacts: new SqliteRunningNameFacts(db, db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), bundleIo, daemonVersion: getDaemonVersion, workspaceRepository: createNodeWorkspaceRepository(), preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")), host: fixedHostEnvironment(), settings: openSettingsStore(),
      inventory: inventoryOver(db), bundleInstallFacts: new SqliteBundleInstallFacts(db, inventoryOver(db)), ...bootstrapRunsOn(bootstrapRepo), runtimeVerifier, probeRegistry, installPlanner, installExecutor,
      packageInstallService, rigInstantiator: createMockInstantiator(), fsOps: realFsOps(), bundleSourceResolver: null,
    });

    const result = await orch.bootstrap({ mode: "apply", sourceRef: specPath, autoApprove: true });

    expect(result.status).toBe("failed");
    expect(result.errors.some((e) => e.includes("manual-only"))).toBe(true);
  });

  // T15: Relative packageRef resolved against spec file directory
  it("relative packageRef resolved against spec file directory", async () => {
    const subDir = path.join(tmpDir, "specs");
    fs.mkdirSync(subDir, { recursive: true });
    const pkgDir = path.join(subDir, "my-pkg");
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": "# Helper" });

    const specYaml = `
schema_version: 1
name: test-rig
version: "1.0"
nodes:
  - id: dev
    runtime: claude-code
    package_refs:
      - ./my-pkg
edges: []
`.trim();
    const specPath = path.join(subDir, "rig.yaml");
    fs.writeFileSync(specPath, specYaml);

    const orch = buildOrchestrator();
    const result = await orch.bootstrap({ mode: "plan", sourceRef: specPath });

    expect(result.status).toBe("planned");
    const resolveStage = result.stages.find((s) => s.stage === "resolve_packages");
    expect(resolveStage?.status).toBe("ok");
  });

  // T17: Mismatched db handle throws at construction
  it("mismatched db handle throws at construction", () => {
    const db2 = createDb();
    migrate(db2, ALL_MIGRATIONS);

    expect(() => {
      composeBootstrapOrchestrator({ projectRigFiles: nodeProjectRigFiles, composedRigRepo: composeRigRepository(db), bundleIo, daemonVersion: getDaemonVersion, workspaceRepository: createNodeWorkspaceRepository(), preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")), host: fixedHostEnvironment(), settings: openSettingsStore(),
        db, inventory: inventoryOver(db), bundleInstallFacts: new SqliteBundleInstallFacts(db, inventoryOver(db)),
        ...bootstrapRunsOn(new BootstrapRepository(new SqliteBootstrapRecords(db2))), // Wrong db
        runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: vi.fn<ExecFn>(), verifications: new SqliteRuntimeVerifications(db), hcHello }),
        probeRegistry: new RequirementsProbeRegistry(nodeRequirementsProbe(vi.fn<ExecFn>())),
        installPlanner: new ExternalInstallPlanner(),
        installExecutor: new ExternalInstallExecutor({ exec: vi.fn<ExecFn>(), journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } }),
        packageInstallService: stubOf<ComposedPackageInstallService>({ sharesConnectionWith: (handle: unknown) => handle === db }),
        rigInstantiator: stubOf<BootstrapDeps["rigInstantiator"]>({}),
        fsOps: realFsOps(), bundleSourceResolver: null,
      });
    }).toThrow(/same db handle/);

    db2.close();
  });

  // T18: github: ref blocked
  it("github: packageRef blocked with structured error", async () => {
    const specYaml = `
schema_version: 1
name: test-rig
version: "1.0"
nodes:
  - id: dev
    runtime: claude-code
    package_refs:
      - github:example/pkg@v1
edges: []
`.trim();
    const specPath = writeSpec(specYaml);
    const orch = buildOrchestrator();

    const result = await orch.bootstrap({ mode: "plan", sourceRef: specPath });

    expect(result.status).toBe("failed");
    expect(result.errors.some((e) => e.includes("Unsupported package ref scheme"))).toBe(true);
  });

  // T14: Plan includes all stage types
  it("plan includes runtime + requirement + install plan stages", async () => {
    const specPath = writeSpec(SIMPLE_SPEC_YAML);
    const orch = buildOrchestrator();

    const result = await orch.bootstrap({ mode: "plan", sourceRef: specPath });

    const stageNames = result.stages.map((s) => s.stage);
    expect(stageNames).toContain("resolve_spec");
    expect(stageNames).toContain("resolve_packages");
    expect(stageNames).toContain("verify_runtimes");
    expect(stageNames).toContain("probe_requirements");
    expect(stageNames).toContain("build_install_plan");
  });

  // T19: Bare apply without --yes and without approvedActionKeys blocks when external installs exist
  it("bare apply blocks when external installs exist but no approval provided", async () => {
    const pkgDir = path.join(tmpDir, "test-pkg");
    const manifestWithReqs = `
schema_version: 1
name: test-pkg
version: "1.0.0"
summary: Test
compatibility:
  runtimes:
    - claude-code
exports:
  skills:
    - source: skills/h
      name: h
      supported_scopes: [project_shared]
      default_scope: project_shared
requirements:
  cli_tools:
    - name: missing-tool
`.trim();
    writePkg(pkgDir, manifestWithReqs, { "skills/h/SKILL.md": "# H" });
    const specPath = writeSpec(SPEC_WITH_PACKAGES_YAML);

    const exec = createMockExec({
      "hc --version": HC_VERSION_OUTPUT,
      "claude --version": "claude 1.0.0",
      "'missing-tool'": Object.assign(new Error("not found"), { code: 1 }),
      "brew list": new Error("Error: No such keg"),
    });
    const orch = buildOrchestrator({ exec });

    // Apply without --yes or approvedActionKeys
    const result = await orch.bootstrap({ mode: "apply", sourceRef: specPath });

    expect(result.status).toBe("failed");
    expect(result.errors.some((e) => e.includes("require approval"))).toBe(true);
    expect(result.stages.some((s) => s.stage === "execute_external_installs" && s.status === "blocked")).toBe(true);
  });

  // T5: Approved external install executed and journaled
  it("approved external install executed and journaled to bootstrap_actions", async () => {
    const pkgDir = path.join(tmpDir, "test-pkg");
    const manifest = `
schema_version: 1
name: test-pkg
version: "1.0.0"
summary: Test
compatibility:
  runtimes: [claude-code]
exports:
  skills:
    - source: skills/h
      name: h
      supported_scopes: [project_shared]
      default_scope: project_shared
requirements:
  cli_tools:
    - name: rg
`.trim();
    writePkg(pkgDir, manifest, { "skills/h/SKILL.md": "# H" });
    const specPath = writeSpec(SPEC_WITH_PACKAGES_YAML);

    const exec = createMockExec({
      "hc --version": HC_VERSION_OUTPUT,
      "claude --version": "claude 1.0.0",
      "'rg'": Object.assign(new Error("not found"), { code: 1 }),
      "brew list": new Error("Error: No such keg"),
      "brew install": "installed",
    });
    const orch = buildOrchestrator({ exec });

    const result = await orch.bootstrap({ mode: "apply", sourceRef: specPath, autoApprove: true });

    const actions = db.prepare("SELECT * FROM bootstrap_actions WHERE bootstrap_id = ? AND action_kind = ?")
      .all(result.runId, "external_install") as { subject_name: string; status: string }[];
    expect(actions.length).toBeGreaterThanOrEqual(1);
    expect(actions.some((a) => a.subject_name === "rg")).toBe(true);
  });

  // T7: Rig import uses instantiator
  it("rig import uses Phase 3 instantiator and journals result", async () => {
    const specPath = writeSpec(SIMPLE_SPEC_YAML);
    const orch = buildOrchestrator();

    const result = await orch.bootstrap({ mode: "apply", sourceRef: specPath, autoApprove: true });

    expect(result.rigId).toBe("rig-1");
    const importActions = db.prepare("SELECT * FROM bootstrap_actions WHERE bootstrap_id = ? AND action_kind = ?")
      .all(result.runId, "rig_import") as { subject_name: string; status: string }[];
    expect(importActions).toHaveLength(1);
    expect(must(importActions[0]).status).toBe("completed");
  });

  // T8: Partial external install failure continues
  it("partial external install failure continues, status = partial", async () => {
    const pkgDir = path.join(tmpDir, "test-pkg");
    const manifest = `
schema_version: 1
name: test-pkg
version: "1.0.0"
summary: Test
compatibility:
  runtimes: [claude-code]
exports:
  skills:
    - source: skills/h
      name: h
      supported_scopes: [project_shared]
      default_scope: project_shared
requirements:
  cli_tools:
    - name: fail-tool
`.trim();
    writePkg(pkgDir, manifest, { "skills/h/SKILL.md": "# H" });
    const specPath = writeSpec(SPEC_WITH_PACKAGES_YAML);

    const exec = vi.fn<ExecFn>((cmd: string) => {
      if (cmd.includes("hc --version")) return Promise.resolve(HC_VERSION_OUTPUT);
      if (cmd.includes("claude --version")) return Promise.resolve("claude 1.0.0");
      if (cmd.includes("command -v")) return Promise.reject(Object.assign(new Error("not found"), { code: 1, cmd, stderr: "" }));
      if (cmd.includes("brew list")) return Promise.reject(new Error("Error: No such keg"));
      if (cmd.includes("brew install")) return Promise.reject(new Error("brew: failed to install"));
      return Promise.reject(new Error("unknown"));
    });
    const orch = buildOrchestrator({ exec });

    const result = await orch.bootstrap({ mode: "apply", sourceRef: specPath, autoApprove: true });

    // External install failure + rig import success -> partial
    expect(result.status).toBe("partial");
    // Rig import should still have happened
    expect(result.stages.some((s) => s.stage === "import_rig" && s.status === "ok")).toBe(true);
  });

  // T10: All actions journaled in seq order
  it("all actions journaled in correct seq order", async () => {
    const specPath = writeSpec(SIMPLE_SPEC_YAML);
    const orch = buildOrchestrator();

    const result = await orch.bootstrap({ mode: "apply", sourceRef: specPath, autoApprove: true });

    const actions = db.prepare("SELECT * FROM bootstrap_actions WHERE bootstrap_id = ? ORDER BY seq ASC")
      .all(result.runId) as { seq: number; action_kind: string }[];
    // Should have at least runtime checks + rig_import
    expect(actions.length).toBeGreaterThanOrEqual(2);
    // Seq should be strictly increasing
    for (let i = 1; i < actions.length; i++) {
      expect(must(actions[i]).seq).toBeGreaterThan(must(actions[i - 1]).seq);
    }
  });

  // An hc of the tested minor line that is not the tested version is accepted (hc-version.ts) and bootstrap goes on, with the warning.
  it("an accepted but untested hc does not block bootstrap, and its warning naming both versions reaches the result", async () => {
    const specPath = writeSpec(SIMPLE_SPEC_YAML);
    const exec = createMockExec({ "hc --version": "hc 0.1.19", "claude --version": "claude 1.0.0", "codex --version": "codex 0.5.0", "command -v": "/usr/local/bin/tool" });
    const result = await buildOrchestrator({ exec }).bootstrap({ mode: "apply", sourceRef: specPath, autoApprove: true });

    expect(result.status).not.toBe("failed");
    const warning = result.warnings.find((w) => w.includes("0.1.19"));
    expect(warning).toContain(HC_TESTED_VERSION);
    const tested = await buildOrchestrator().bootstrap({ mode: "apply", sourceRef: writeSpec(SIMPLE_SPEC_YAML), autoApprove: true });
    expect(tested.warnings.some((w) => w.includes("untested"))).toBe(false);
  });

  // T11: --yes auto-approves auto_approvable actions (with real external install)
  it("--yes auto-approves auto_approvable action and executor runs it", async () => {
    const pkgDir = path.join(tmpDir, "test-pkg");
    const manifest = `
schema_version: 1
name: test-pkg
version: "1.0.0"
summary: Test
compatibility:
  runtimes: [claude-code]
exports:
  skills:
    - source: skills/h
      name: h
      supported_scopes: [project_shared]
      default_scope: project_shared
requirements:
  cli_tools:
    - name: missing-cli
`.trim();
    writePkg(pkgDir, manifest, { "skills/h/SKILL.md": "# H" });
    const specPath = writeSpec(SPEC_WITH_PACKAGES_YAML);

    const brewInstalls: string[] = [];
    const exec = vi.fn<ExecFn>((cmd: string) => {
      if (cmd.includes("hc --version")) return Promise.resolve(HC_VERSION_OUTPUT);
      if (cmd.includes("claude --version")) return Promise.resolve("claude 1.0.0");
      if (cmd.includes("command -v")) return Promise.reject(Object.assign(new Error("not found"), { code: 1, cmd, stderr: "" }));
      if (cmd.includes("brew list")) return Promise.reject(new Error("Error: No such keg"));
      if (cmd.includes("brew install")) { brewInstalls.push(cmd); return Promise.resolve("ok"); }
      return Promise.reject(new Error("unknown"));
    });
    const orch = buildOrchestrator({ exec });

    // Without --yes, this would block
    await orch.bootstrap({ mode: "apply", sourceRef: specPath, autoApprove: true });

    // --yes should have auto-approved and executor should have run brew install
    expect(brewInstalls.length).toBeGreaterThanOrEqual(1);
    expect(brewInstalls[0]).toContain("missing-cli");
  });

  // T16: Mixed seq ordering across orchestrator-journaled + executor-journaled rows (startSeq handoff)
  it("mixed seq ordering across runtime_check + external_install + package_install + rig_import", async () => {
    const pkgDir = path.join(tmpDir, "test-pkg");
    const manifest = `
schema_version: 1
name: test-pkg
version: "1.0.0"
summary: Test
compatibility:
  runtimes: [claude-code]
exports:
  skills:
    - source: skills/h
      name: h
      supported_scopes: [project_shared]
      default_scope: project_shared
requirements:
  cli_tools:
    - name: rg
`.trim();
    writePkg(pkgDir, manifest, { "skills/h/SKILL.md": "# H" });
    const specPath = writeSpec(SPEC_WITH_PACKAGES_YAML);

    const exec = createMockExec({
      "hc --version": HC_VERSION_OUTPUT,
      "claude --version": "claude 1.0.0",
      "'rg'": Object.assign(new Error("not found"), { code: 1 }),
      "brew list": new Error("Error: No such keg"),
      "brew install": "installed",
    });
    const orch = buildOrchestrator({ exec });

    const result = await orch.bootstrap({ mode: "apply", sourceRef: specPath, autoApprove: true });

    const actions = db.prepare("SELECT action_kind, seq FROM bootstrap_actions WHERE bootstrap_id = ? ORDER BY seq")
      .all(result.runId) as { action_kind: string; seq: number }[];

    // Should have: runtime_check(s), requirement_check(s), external_install(s), package_install, rig_import
    // All with strictly increasing seq and no gaps between orchestrator and executor rows
    const kinds = actions.map((a) => a.action_kind);
    expect(kinds).toContain("runtime_check");
    expect(kinds).toContain("external_install"); // Written by executor with startSeq
    expect(kinds).toContain("rig_import");
    // Seq strictly increasing
    for (let i = 1; i < actions.length; i++) {
      expect(must(actions[i]).seq).toBeGreaterThan(must(actions[i - 1]).seq);
    }
    // Runtime checks before external_install before rig_import
    const firstRuntime = actions.findIndex((a) => a.action_kind === "runtime_check");
    const firstExternal = actions.findIndex((a) => a.action_kind === "external_install");
    const firstRigImport = actions.findIndex((a) => a.action_kind === "rig_import");
    expect(firstRuntime).toBeLessThan(firstExternal);
    expect(firstExternal).toBeLessThan(firstRigImport);
  });

  // T20: selective approvedActionKeys execution
  it("apply with approvedActionKeys selects specific actions for execution", async () => {
    const pkgDir = path.join(tmpDir, "test-pkg");
    const manifest = `
schema_version: 1
name: test-pkg
version: "1.0.0"
summary: Test
compatibility:
  runtimes:
    - claude-code
exports:
  skills:
    - source: skills/h
      name: h
      supported_scopes: [project_shared]
      default_scope: project_shared
requirements:
  cli_tools:
    - name: tool-a
    - name: tool-b
`.trim();
    writePkg(pkgDir, manifest, { "skills/h/SKILL.md": "# H" });
    const specPath = writeSpec(SPEC_WITH_PACKAGES_YAML);

    const execCalls: string[] = [];
    const exec = vi.fn<ExecFn>((cmd: string) => {
      execCalls.push(cmd);
      if (cmd.includes("hc --version")) return Promise.resolve(HC_VERSION_OUTPUT);
      if (cmd.includes("claude --version")) return Promise.resolve("claude 1.0.0");
      if (cmd.includes("command -v")) return Promise.reject(Object.assign(new Error("not found"), { code: 1, cmd, stderr: "" }));
      if (cmd.includes("brew list")) return Promise.reject(new Error("Error: No such keg"));
      if (cmd.includes("brew install")) return Promise.resolve("ok");
      return Promise.reject(new Error("unknown"));
    });
    const orch = buildOrchestrator({ exec });

    // Approve only tool-a
    await orch.bootstrap({
      mode: "apply",
      sourceRef: specPath,
      approvedActionKeys: ["external_install:cli_tool:tool-a"],
    });

    // tool-a should be executed, tool-b should be skipped
    const brewInstalls = execCalls.filter((c) => c.includes("brew install"));
    expect(brewInstalls.some((c) => c.includes("tool-a"))).toBe(true);
    expect(brewInstalls.some((c) => c.includes("tool-b"))).toBe(false);
  });

  // T21: Unknown approved action keys with real external installs -> blocks
  it("invalid approvedActionKeys with real installs still blocks", async () => {
    const pkgDir = path.join(tmpDir, "test-pkg");
    const manifest = `
schema_version: 1
name: test-pkg
version: "1.0.0"
summary: Test
compatibility:
  runtimes:
    - claude-code
exports:
  skills:
    - source: skills/h
      name: h
      supported_scopes: [project_shared]
      default_scope: project_shared
requirements:
  cli_tools:
    - name: missing-tool
`.trim();
    writePkg(pkgDir, manifest, { "skills/h/SKILL.md": "# H" });
    const specPath = writeSpec(SPEC_WITH_PACKAGES_YAML);

    const exec = createMockExec({
      "hc --version": HC_VERSION_OUTPUT,
      "claude --version": "claude 1.0.0",
      "'missing-tool'": Object.assign(new Error("not found"), { code: 1 }),
      "brew list": new Error("Error: No such keg"),
    });
    const orch = buildOrchestrator({ exec });

    // Provide only invalid keys — should still block because no real actions are approved
    const result = await orch.bootstrap({
      mode: "apply",
      sourceRef: specPath,
      approvedActionKeys: ["external_install:cli_tool:nonexistent"],
    });

    expect(result.status).toBe("failed");
    expect(result.errors.some((e) => e.includes("require approval"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("Unknown approved action key"))).toBe(true);
  });

  // T22: Overlapping requirements from two packages deduplicated
  it("overlapping requirements from multiple packages deduplicated to one action", async () => {
    // Create two packages that both require 'ripgrep'
    const pkg1Dir = path.join(tmpDir, "pkg-a");
    const pkg2Dir = path.join(tmpDir, "pkg-b");
    const manifest1 = `
schema_version: 1
name: pkg-a
version: "1.0.0"
summary: Package A
compatibility:
  runtimes: [claude-code]
exports:
  skills:
    - source: skills/a
      name: a
      supported_scopes: [project_shared]
      default_scope: project_shared
requirements:
  cli_tools:
    - name: ripgrep
`.trim();
    const manifest2 = `
schema_version: 1
name: pkg-b
version: "1.0.0"
summary: Package B
compatibility:
  runtimes: [claude-code]
exports:
  skills:
    - source: skills/b
      name: b
      supported_scopes: [project_shared]
      default_scope: project_shared
requirements:
  cli_tools:
    - name: ripgrep
`.trim();
    writePkg(pkg1Dir, manifest1, { "skills/a/SKILL.md": "# A" });
    writePkg(pkg2Dir, manifest2, { "skills/b/SKILL.md": "# B" });

    const specYaml = `
schema_version: 1
name: test-rig
version: "1.0"
nodes:
  - id: dev1
    runtime: claude-code
    package_refs:
      - ./pkg-a
  - id: dev2
    runtime: claude-code
    package_refs:
      - ./pkg-b
edges: []
`.trim();
    const specPath = writeSpec(specYaml);

    const exec = createMockExec({
      "hc --version": HC_VERSION_OUTPUT,
      "claude --version": "claude 1.0.0",
      "'ripgrep'": Object.assign(new Error("not found"), { code: 1 }),
      "brew list": new Error("Error: No such keg"),
    });
    const orch = buildOrchestrator({ exec });

    const result = await orch.bootstrap({ mode: "plan", sourceRef: specPath });

    expect(result.status).toBe("planned");
    const planStage = result.stages.find((s) => s.stage === "build_install_plan");
    const detail = planStage?.detail as { actions: { requirementName: string }[] };
    // Should be deduplicated to 1 action for ripgrep, not 2
    const ripgrepActions = detail.actions.filter((a) => a.requirementName === "ripgrep");
    expect(ripgrepActions).toHaveLength(1);
  });

  // T23: plan probe_requirements.detail includes per-requirement results
  it("plan probe_requirements detail includes per-requirement results with status", async () => {
    const pkgDir = path.join(tmpDir, "test-pkg");
    const manifest = `
schema_version: 1
name: test-pkg
version: "1.0.0"
summary: Test
compatibility:
  runtimes: [claude-code]
exports:
  skills:
    - source: skills/h
      name: h
      supported_scopes: [project_shared]
      default_scope: project_shared
requirements:
  cli_tools:
    - name: git
    - name: missing-tool
`.trim();
    writePkg(pkgDir, manifest, { "skills/h/SKILL.md": "# H" });
    const specPath = writeSpec(SPEC_WITH_PACKAGES_YAML);

    const exec = createMockExec({
      "hc --version": HC_VERSION_OUTPUT,
      "claude --version": "claude 1.0.0",
      "'git'": "/usr/bin/git",
      "'missing-tool'": Object.assign(new Error("not found"), { code: 1 }),
    });
    const orch = buildOrchestrator({ exec });

    const result = await orch.bootstrap({ mode: "plan", sourceRef: specPath });

    const reqStage = result.stages.find((s) => s.stage === "probe_requirements");
    expect(reqStage).toBeDefined();
    const detail = must(reqStage).detail as { probed: number; results: { name: string; kind: string; status: string; detectedPath: string | null }[] };
    expect(detail.probed).toBe(2);
    expect(detail.results).toHaveLength(2);

    const gitResult = detail.results.find((r) => r.name === "git");
    expect(gitResult).toBeDefined();
    expect(must(gitResult).status).toBe("installed");
    expect(must(gitResult).detectedPath).toBeTruthy();

    const missingResult = detail.results.find((r) => r.name === "missing-tool");
    expect(missingResult).toBeDefined();
    expect(must(missingResult).status).toBe("missing");
  });

  // T24: Package install failure skips rig import (R1-F4.3)
  it("package install failure skips rig import with status=failed", async () => {
    // Create a package that will fail install (incompatible runtime)
    const pkgDir = path.join(tmpDir, "test-pkg");
    const manifest = `
schema_version: 1
name: codex-only-pkg
version: "1.0.0"
summary: Only works on codex
compatibility:
  runtimes:
    - codex
exports:
  skills:
    - source: skills/h
      name: h
      supported_scopes: [project_shared]
      default_scope: project_shared
`.trim();
    writePkg(pkgDir, manifest, { "skills/h/SKILL.md": "# H" });
    const specPath = writeSpec(SPEC_WITH_PACKAGES_YAML);

    const orch = buildOrchestrator();
    const result = await orch.bootstrap({ mode: "apply", sourceRef: specPath, autoApprove: true });

    expect(result.status).toBe("failed");
    // import_rig should be skipped
    const importStage = result.stages.find((s) => s.stage === "import_rig");
    expect(importStage?.status).toBe("skipped");
    expect(result.errors.some((e) => e.includes("skipped"))).toBe(true);
  });

  // === P7-T05: Bundle source tests ===

  // T25: Real bundle bootstrap happy path
  it("bootstrap from rig_bundle resolves vendored packages", async () => {
    // Create a real bundle
    const { LegacyBundleAssembler: BundleAssembler } = await import("../src/domain/bundle/bundle-assembler.js"); // TODO: AS-T12
    const { computeIntegrity, writeIntegrity } = await import("../src/domain/bundle/bundle-integrity.js");
    const { pack } = await import("./helpers/bundle-io.js");
    const { LegacyBundleSourceResolver: BundleSourceResolver } = await import("../src/domain/bundle/bundle-source-resolver.js"); // TODO: AS-T12

    // Write package source
    const pkgDir = path.join(tmpDir, "src-pkg");
    writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": "# Helper" });

    // Write spec
    const specPath = writeSpec(SPEC_WITH_PACKAGES_YAML);

    // Assemble bundle
    const staging = path.join(tmpDir, "staging");
    const assembler = new BundleAssembler({
      fsOps: {
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        exists: (p: string) => fs.existsSync(p),
        mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
        writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); },
        copyDir: (s: string, d: string) => { fs.cpSync(s, d, { recursive: true }); },
      },
      clock: systemClock,
    });
    assembler.assemble({
      specPath, outputDir: staging, bundleName: "test-bundle", bundleVersion: "0.1.0",
      packages: [{ name: "test-pkg", version: "1.0.0", sourcePath: pkgDir, originalSource: "./test-pkg", manifestHash: "h1" }],
    });

    // Add integrity
    const integrityFsOps = {
      readFile: (p: string) => fs.readFileSync(p, "utf-8"),
      readFileBuffer: (p: string) => fs.readFileSync(p),
      writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); },
      exists: (p: string) => fs.existsSync(p),
      walkFiles: (dir: string) => { const r: string[] = []; function w(d: string, pre: string) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) w(path.join(d, e.name), pre ? `${pre}/${e.name}` : e.name); else r.push(pre ? `${pre}/${e.name}` : e.name); } } w(dir, ""); return r; },
    };
    const integrity = computeIntegrity(staging, integrityFsOps);
    writeIntegrity(staging, integrity, integrityFsOps, systemClock);

    // Pack
    const bundlePath = path.join(tmpDir, "test.rigbundle");
    await pack(staging, bundlePath);

    // Bootstrap from bundle
    const bundleResolver = new BundleSourceResolver({ host: fixedHostEnvironment(), fsOps: realFsOps(), ...resolverIo, clock: systemClock });
    // workspaces-zl0: record the temp folder THIS bootstrap's resolver makes, so the cleanup check below judges only it
    // and never the shared os.tmpdir(), where another run's rigbundle-* folders may be (seen 2026-11-19: 11 of them).
    const madeByThisRun: string[] = [];
    const resolveBundle = bundleResolver.resolve.bind(bundleResolver);
    bundleResolver.resolve = async (bundle: string) => { const resolved = await resolveBundle(bundle); madeByThisRun.push(resolved.tempDir); return resolved; };
    const exec = createMockExec({
      "hc --version": HC_VERSION_OUTPUT,
      "claude --version": "claude 1.0.0",
    });
    const bootstrapRepo = new (await import("../src/domain/bootstrap-repository.js")).BootstrapRepository(new SqliteBootstrapRecords(db));
    const runtimeVerifier = new (await import("../src/domain/runtime-verifier.js")).RuntimeVerifier({ clock: systemClock, exec, verifications: new SqliteRuntimeVerifications(db), hcHello });
    const probeRegistry = new (await import("../src/domain/requirements-probe.js")).RequirementsProbeRegistry(nodeRequirementsProbe(exec), { platform: "darwin" });
    const installPlanner = new (await import("../src/domain/external-install-planner.js")).ExternalInstallPlanner({ platform: "darwin" });
    const installExecutor = new (await import("../src/domain/external-install-executor.js")).ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } });
    const packageRepo = new (await import("../src/adapters/sqlite-package-repository.js")).SqlitePackageRepository(db);
    const installRepo = new (await import("../src/adapters/sqlite-install-repository.js")).SqliteInstallRepository(db);
    const installEngine = new (await import("../src/domain/install-engine.js")).InstallEngine(installRepo, realEngineFsOps());
    const installVerifier = new (await import("../src/domain/install-verifier.js")).InstallVerifier(installRepo, packageRepo, { readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p) });
    const packageInstallService = composePackageInstallService({ packageRepo, installRepo, installEngine, installVerifier });

    const { BootstrapOrchestrator: BO } = await import("../src/domain/bootstrap-orchestrator.js");
    const orch = new BO({ specFile: nodeBootstrapSpecFile, runningNameFacts: new SqliteRunningNameFacts(db, db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), bundleIo,
      daemonVersion: getDaemonVersion,
      workspaceRepository: createNodeWorkspaceRepository(),
      preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")),
      host: fixedHostEnvironment(),
      inventory: inventoryOver(db), bundleInstallFacts: new SqliteBundleInstallFacts(db, inventoryOver(db)), ...bootstrapRunsOn(bootstrapRepo), runtimeVerifier, probeRegistry,
      installPlanner, installExecutor: installExecutor, packageInstallService,
      rigInstantiator: createMockInstantiator(),
      fsOps: realFsOps(),
      bundleSourceResolver: bundleResolver,
    });

    const result = await orch.bootstrap({ mode: "plan", sourceRef: bundlePath, sourceKind: "rig_bundle" });

    expect(result.status).toBe("planned");
    expect(result.stages.some((s) => s.stage === "resolve_spec" && s.status === "ok")).toBe(true);
    expect(result.stages.some((s) => s.stage === "resolve_packages" && s.status === "ok")).toBe(true);

    // Verify source_kind recorded
    const run = db.prepare("SELECT source_kind FROM bootstrap_runs WHERE id = ?")
      .get(result.runId) as { source_kind: string };
    expect(run.source_kind).toBe("rig_bundle");

    // Verify temp dir was cleaned up by the orchestrator's finally block: the one folder this run's resolver made is gone.
    expect(madeByThisRun, "the bundle was resolved through this run's resolver, once").toHaveLength(1);
    const [made] = madeByThisRun;
    if (made === undefined) throw new Error("resolver did not make a temp folder");
    expect(path.basename(made).startsWith("rigbundle-"), "it is the resolver's own temp folder").toBe(true);
    expect(fs.existsSync(made), `${made} was left behind`).toBe(false);
  });

  // workspaces-jo8mm: a colliding v1 local .rigbundle must refuse before external installs OR package installs run,
  // and must still clean up its unpacked rigbundle-* temp folder.
  it.each(["running", "stopped"] as const)(
    "workspaces-jo8mm: v1 rig_bundle apply refuses colliding %s rig before external or package installs and cleans up temp dir",
    async (existingState) => {
      const { LegacyBundleAssembler: BundleAssembler } = await import("../src/domain/bundle/bundle-assembler.js");
      const { computeIntegrity, writeIntegrity } = await import("../src/domain/bundle/bundle-integrity.js");
      const { pack } = await import("./helpers/bundle-io.js");
      const { LegacyBundleSourceResolver: BundleSourceResolver } = await import("../src/domain/bundle/bundle-source-resolver.js");

      const pkgDir = path.join(tmpDir, `src-pkg-${existingState}`);
      writePkg(pkgDir, VALID_MANIFEST_YAML, { "skills/helper/SKILL.md": "# Helper" });
      const specPath = writeSpec(SPEC_WITH_PACKAGES_YAML);
      const staging = path.join(tmpDir, `staging-${existingState}`);
      const assembler = new BundleAssembler({
        fsOps: {
          readFile: (p: string) => fs.readFileSync(p, "utf-8"),
          exists: (p: string) => fs.existsSync(p),
          mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
          writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); },
          copyDir: (s: string, d: string) => { fs.cpSync(s, d, { recursive: true }); },
        },
        clock: systemClock,
      });
      assembler.assemble({
        specPath, outputDir: staging, bundleName: "test-bundle", bundleVersion: "0.1.0",
        packages: [{ name: "test-pkg", version: "1.0.0", sourcePath: pkgDir, originalSource: "./test-pkg", manifestHash: "h1" }],
      });
      const integrityFsOps = {
        readFile: (p: string) => fs.readFileSync(p, "utf-8"),
        readFileBuffer: (p: string) => fs.readFileSync(p),
        writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); },
        exists: (p: string) => fs.existsSync(p),
        walkFiles: (dir: string) => { const r: string[] = []; function w(d: string, pre: string) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) w(path.join(d, e.name), pre ? `${pre}/${e.name}` : e.name); else r.push(pre ? `${pre}/${e.name}` : e.name); } } w(dir, ""); return r; },
      };
      writeIntegrity(staging, computeIntegrity(staging, integrityFsOps), integrityFsOps, systemClock);
      const bundlePath = path.join(tmpDir, `collide-${existingState}.rigbundle`);
      await pack(staging, bundlePath);

      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const existingRig = rigRepo.createRig("test-rig");
      if (existingState === "running") {
        const { SessionRegistry } = await import("../src/domain/session-registry.js");
        const { SqliteSessionRecords } = await import("../src/adapters/sqlite-session-records.js");
        const { forceSessionStatus } = await import("./helpers/force-session-status.js");
        const node = rigRepo.addNode(existingRig.id, mintLogicalId("dev"), { runtime: "claude-code" });
        const sessions = new SessionRegistry(new SqliteSessionRecords(db));
        const session = sessions.registerSession(node.id, mintSessionName("dev@test-rig"));
        forceSessionStatus(sessions, session.id, "running");
      }

      const bundleResolver = new BundleSourceResolver({ host: fixedHostEnvironment(), fsOps: realFsOps(), ...resolverIo, clock: systemClock });
      const madeByThisRun: string[] = [];
      const resolveBundle = bundleResolver.resolve.bind(bundleResolver);
      bundleResolver.resolve = async (bundle: string) => { const resolved = await resolveBundle(bundle); madeByThisRun.push(resolved.tempDir); return resolved; };

      const exec = createMockExec({ "hc --version": HC_VERSION_OUTPUT, "claude --version": "claude 1.0.0" });
      const bootstrapRepo = new (await import("../src/domain/bootstrap-repository.js")).BootstrapRepository(new SqliteBootstrapRecords(db));
      const runtimeVerifier = new (await import("../src/domain/runtime-verifier.js")).RuntimeVerifier({ clock: systemClock, exec, verifications: new SqliteRuntimeVerifications(db), hcHello });
      const probeRegistry = new (await import("../src/domain/requirements-probe.js")).RequirementsProbeRegistry(nodeRequirementsProbe(exec), { platform: "darwin" });
      const installPlanner = new (await import("../src/domain/external-install-planner.js")).ExternalInstallPlanner({ platform: "darwin" });
      const installExecutor = new (await import("../src/domain/external-install-executor.js")).ExternalInstallExecutor({ exec, journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } });
      const executeSpy = vi.spyOn(installExecutor, "execute");
      const packageRepo = new (await import("../src/adapters/sqlite-package-repository.js")).SqlitePackageRepository(db);
      const installRepo = new (await import("../src/adapters/sqlite-install-repository.js")).SqliteInstallRepository(db);
      const installEngine = new (await import("../src/domain/install-engine.js")).InstallEngine(installRepo, realEngineFsOps());
      const installVerifier = new (await import("../src/domain/install-verifier.js")).InstallVerifier(installRepo, packageRepo, { readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p) });
      const packageInstallService = composePackageInstallService({ packageRepo, installRepo, installEngine, installVerifier });
      const installPkgSpy = vi.spyOn(packageInstallService, "install");
      const mockInstantiator = createMockInstantiator();
      const instantiateSpy = vi.spyOn(mockInstantiator, "instantiate");

      const { BootstrapOrchestrator: BO } = await import("../src/domain/bootstrap-orchestrator.js");
      const orch = new BO({
        specFile: nodeBootstrapSpecFile, runningNameFacts: new SqliteRunningNameFacts(db, db), rigRepo, bundleIo,
        daemonVersion: getDaemonVersion, workspaceRepository: createNodeWorkspaceRepository(),
        preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")),
        host: fixedHostEnvironment(), inventory: inventoryOver(db),
        bundleInstallFacts: new SqliteBundleInstallFacts(db, inventoryOver(db)), ...bootstrapRunsOn(bootstrapRepo),
        runtimeVerifier, probeRegistry, installPlanner, installExecutor, packageInstallService,
        rigInstantiator: mockInstantiator, fsOps: realFsOps(), bundleSourceResolver: bundleResolver,
      });

      const targetRoot = path.join(tmpDir, `target-${existingState}`);
      fs.mkdirSync(targetRoot, { recursive: true });
      const result = await orch.bootstrap({
        mode: "apply", sourceRef: bundlePath, sourceKind: "rig_bundle",
        bundleInstallPolicy: "local_bootstrap", targetRoot, autoApprove: true,
      });

      expect(result.status).toBe("failed");
      expect(executeSpy).not.toHaveBeenCalled();
      expect(installPkgSpy).not.toHaveBeenCalled();
      expect(instantiateSpy).not.toHaveBeenCalled();
      expect(fs.readdirSync(targetRoot)).toEqual([]);
      expect(madeByThisRun).toHaveLength(1);
      expect(fs.existsSync(must(madeByThisRun[0]))).toBe(false);
      const importStage = result.stages.find((s) => s.stage === "import_rig" && s.status === "failed");
      expect(importStage).toBeDefined();
      expect((must(importStage).detail as { code?: string }).code).toBe(existingState === "running" ? "rig_name_running" : "preflight_failed");
      expect(result.bundleInstall?.existing).toHaveLength(1);
    },
  );

  // T26: rig_bundle with null resolver throws
  it("rig_bundle with null bundleSourceResolver throws", async () => {
    const specPath = writeSpec(SIMPLE_SPEC_YAML);
    const orch = buildOrchestrator();

    await expect(
      orch.bootstrap({ mode: "plan", sourceRef: specPath, sourceKind: "rig_bundle" })
    ).rejects.toThrow(/BundleSourceResolver required/);
  });

  // T26: bootstrap_runs records source_kind from options
  it("bootstrap_runs records source_kind from options", async () => {
    const specPath = writeSpec(SIMPLE_SPEC_YAML);
    const orch = buildOrchestrator();

    const result = await orch.bootstrap({ mode: "plan", sourceRef: specPath, sourceKind: "rig_spec" });

    const run = db.prepare("SELECT source_kind FROM bootstrap_runs WHERE id = ?")
      .get(result.runId) as { source_kind: string };
    expect(run.source_kind).toBe("rig_spec");
  });

  it("rejects service-backed pod-bundle launch with honest error before instantiate", async () => {
    const { pack } = await import("./helpers/bundle-io.js");
    const { computeIntegrity } = await import("../src/domain/bundle/bundle-integrity.js");
    const { PodBundleSourceResolver } = await import("../src/domain/bundle/bundle-source-resolver.js");

    // Build a minimal v2 pod bundle with a service-backed rig spec
    const staging = path.join(tmpDir, "svc-bundle-staging");
    fs.mkdirSync(staging, { recursive: true });

    const svcSpecYaml = `
version: "0.2"
name: svc-bundle-rig
summary: A service-backed rig in a bundle
services:
  kind: compose
  compose_file: svc.compose.yaml
  wait_for:
    - url: http://127.0.0.1:8200/health
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: "local:agents/impl"
        runtime: claude-code
        profile: default
        cwd: .
    edges: []
edges: []
`.trim();
    fs.writeFileSync(path.join(staging, "rig.yaml"), svcSpecYaml);
    fs.writeFileSync(path.join(staging, "svc.compose.yaml"), "version: '3.8'\nservices:\n  vault:\n    image: hashicorp/vault:1.15\n");
    // Compute integrity over content files before writing bundle.yaml
    const integrityFsOps = {
      readFile: (p: string) => fs.readFileSync(p, "utf-8"),
      readFileBuffer: (p: string) => fs.readFileSync(p),
      writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); },
      exists: (p: string) => fs.existsSync(p),
      walkFiles: (dir: string) => { const r: string[] = []; function w(d: string, pre: string) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.isDirectory()) w(path.join(d, e.name), pre ? `${pre}/${e.name}` : e.name); else r.push(pre ? `${pre}/${e.name}` : e.name); } } w(dir, ""); return r; },
    };
    const integrity = computeIntegrity(staging, integrityFsOps);
    const integrityYaml = `  algorithm: ${integrity.algorithm}\n  files:\n` +
      Object.entries(integrity.files).map(([k, v]) => `    ${k}: ${v}`).join("\n");

    fs.writeFileSync(path.join(staging, "bundle.yaml"), `
schema_version: 2
name: svc-bundle
version: "0.1.0"
created_at: "2026-04-09T00:00:00Z"
rig_spec: rig.yaml
agents: []
integrity:
${integrityYaml}
`.trim());

    const bundlePath = path.join(tmpDir, "svc-test.rigbundle");
    await pack(staging, bundlePath);

    // The resolver extracts into os.tmpdir(). That directory is shared by every concurrently running test
    // file and every other run on the host, and any of them may create (and later remove) its own
    // `podbundle-*` directory while this test runs: counting new ones there blamed this test for them.
    // Give the resolver a private TMPDIR for exactly this call, so any `podbundle-*` found is its own.
    const tmpBase = fs.mkdtempSync(path.join(tmpDir, "private-tmpdir-"));
    const preExistingDirs = new Set(fs.readdirSync(tmpBase).filter((d) => d.startsWith("podbundle-")));

    const podBundleResolver = new PodBundleSourceResolver({ host: fixedHostEnvironment(), ...resolverIo });
    const { LegacyBundleSourceResolver: BundleSourceResolver } = await import("../src/domain/bundle/bundle-source-resolver.js");
    const legacyBundleResolver = new BundleSourceResolver({ host: fixedHostEnvironment(), fsOps: realFsOps(), ...resolverIo, clock: systemClock });
    const mockPodInstantiator = { db, instantiate: vi.fn() };

    const orch = new BootstrapOrchestrator({ specFile: nodeBootstrapSpecFile, projectRigFiles: nodeProjectRigFiles,  runningNameFacts: new SqliteRunningNameFacts(db, db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), bundleIo, daemonVersion: getDaemonVersion, workspaceRepository: createNodeWorkspaceRepository(), preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")), host: fixedHostEnvironment(), settings: openSettingsStore(),
      inventory: inventoryOver(db), bundleInstallFacts: new SqliteBundleInstallFacts(db, inventoryOver(db)),
      ...bootstrapRunsOn(new BootstrapRepository(new SqliteBootstrapRecords(db))),
      runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: createMockExec({}), verifications: new SqliteRuntimeVerifications(db), hcHello }),
      probeRegistry: new RequirementsProbeRegistry(nodeRequirementsProbe(createMockExec({}))),
      installPlanner: new ExternalInstallPlanner(),
      installExecutor: new ExternalInstallExecutor({ exec: createMockExec({}), journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } }),
      packageInstallService: composePackageInstallService({
        packageRepo: new PackageRepository(db),
        installRepo: new InstallRepository(db),
        installEngine: new InstallEngine(new InstallRepository(db), realEngineFsOps()),
        installVerifier: new InstallVerifier(new InstallRepository(db), new PackageRepository(db), {
          readFile: (p) => fs.readFileSync(p, "utf-8"), exists: (p) => fs.existsSync(p),
        }),
      }),
      rigInstantiator: createMockInstantiator(),
      fsOps: realFsOps(),
      bundleSourceResolver: legacyBundleResolver,
      podBundleSourceResolver: podBundleResolver,
      podInstantiator: stubOf<PodInstantiatorArg>(mockPodInstantiator),
    });

    // TMPDIR is changed only around this one call, and restored on every path (including a failed positive control).
    const inheritedTmpdir = process.env["TMPDIR"];
    process.env["TMPDIR"] = tmpBase;
    let result;
    try {
      expect(os.tmpdir(), "positive control: the resolver's os.tmpdir() is the private one").toBe(tmpBase);
      result = await orch.bootstrap({ mode: "apply", sourceRef: bundlePath, sourceKind: "rig_bundle" });
    } finally {
      if (inheritedTmpdir === undefined) delete process.env["TMPDIR"]; else process.env["TMPDIR"] = inheritedTmpdir;
    }

    expect(result.status).toBe("failed");
    expect(result.errors.some((e: string) => e.includes("Service-backed rigs cannot be launched from .rigbundle"))).toBe(true);
    const resolveStage = result.stages.find((s) => s.stage === "resolve_spec" && s.status === "failed");
    expect(resolveStage).toBeDefined();
    expect((must(resolveStage).detail as Record<string, unknown>)["code"]).toBe("services_unsupported");
    // Must NOT have called instantiate
    expect(mockPodInstantiator.instantiate).not.toHaveBeenCalled();
    // Temp dir must be cleaned up even on rejection — only check dirs created during this test
    const postDirs = fs.readdirSync(tmpBase).filter((d) =>
      d.startsWith("podbundle-") && !preExistingDirs.has(d)
    );
    expect(postDirs).toHaveLength(0);
  });

  // AS-T08b: pod-aware rig spec delegates to podInstantiator
  it("pod-aware rig spec delegates to podInstantiator via bootstrap", async () => {
    const podSpecYaml = `
version: "0.2"
name: pod-test-rig
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: "local:agents/impl"
        profile: default
        runtime: claude-code
        cwd: .
    edges: []
edges: []
`.trim();
    const specPath = path.join(tmpDir, "pod-spec.yaml");
    fs.writeFileSync(specPath, podSpecYaml);

    // Mock podInstantiator
    type PodInstantiateOutcome = Awaited<ReturnType<PodInstantiatorArg["instantiate"]>>;
    const mockPodInstantiator = {
      db,
      instantiate: vi.fn<PodInstantiatorArg["instantiate"]>(() => Promise.resolve(stubOf<PodInstantiateOutcome>({
        ok: true as const,
        result: { rigId: mintRigId("rig-pod-1"), specName: "pod-test-rig", specVersion: "0.2", nodes: [{ logicalId: mintLogicalId("dev.impl"), status: "launched" as const }] },
      }))),
    };

    const orch = new BootstrapOrchestrator({ specFile: nodeBootstrapSpecFile, projectRigFiles: nodeProjectRigFiles,  runningNameFacts: new SqliteRunningNameFacts(db, db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), bundleIo, daemonVersion: getDaemonVersion, workspaceRepository: createNodeWorkspaceRepository(), preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")), host: fixedHostEnvironment(), settings: openSettingsStore(),
      inventory: inventoryOver(db), bundleInstallFacts: new SqliteBundleInstallFacts(db, inventoryOver(db)),
      ...bootstrapRunsOn(new BootstrapRepository(new SqliteBootstrapRecords(db))),
      runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: createMockExec({}), verifications: new SqliteRuntimeVerifications(db), hcHello }),
      probeRegistry: new RequirementsProbeRegistry(nodeRequirementsProbe(createMockExec({}))),
      installPlanner: new ExternalInstallPlanner(),
      installExecutor: new ExternalInstallExecutor({ exec: createMockExec({}), journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } }),
      packageInstallService: composePackageInstallService({
        packageRepo: new PackageRepository(db),
        installRepo: new InstallRepository(db),
        installEngine: new InstallEngine(new InstallRepository(db), realEngineFsOps()),
        installVerifier: new InstallVerifier(new InstallRepository(db), new PackageRepository(db), {
          readFile: (p) => fs.readFileSync(p, "utf-8"), exists: (p) => fs.existsSync(p),
        }),
      }),
      rigInstantiator: createMockInstantiator(),
      fsOps: realFsOps(),
      bundleSourceResolver: null,
      podInstantiator: stubOf<PodInstantiatorArg>(mockPodInstantiator),
    });

    const result = await orch.bootstrap({ mode: "apply", sourceRef: specPath, sourceKind: "rig_spec" });
    expect(result.status).toBe("completed");
    expect(result.rigId).toBe("rig-pod-1");
    expect(mockPodInstantiator.instantiate).toHaveBeenCalledTimes(1);

    // The run records the rig it produced, as the flat-spec path does, so the launch spec can be traced to the rig.
    const run = db.prepare("SELECT status, rig_id, source_ref FROM bootstrap_runs WHERE id = ?")
      .get(result.runId) as { status: string; rig_id: string | null; source_ref: string };
    expect(run).toEqual({ status: "completed", rig_id: "rig-pod-1", source_ref: specPath });
  });

  // --- Conveyor-Trust Minimal Fix (OPR.0.3.2.CT) — guard verdict
  //     qitem-20260518082933 BLOCKER 1: mixed launched+attention_required
  //     must NOT be surfaced as "completed"; orchestrator must route
  //     attention_required nodes through a partial+blocked import_rig
  //     stage carrying attentionNodes so the route can build the
  //     3-part error.

  it("OPR.0.3.2.CT BLOCKER-1: mixed launched + attention_required → status=partial, import_rig stage=blocked with attentionNodes", async () => {
    const podSpecYaml = `
version: "0.2"
name: pod-mixed-rig
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: "local:agents/impl"
        profile: default
        runtime: claude-code
        cwd: .
      - id: qa
        agent_ref: "local:agents/qa"
        profile: default
        runtime: claude-code
        cwd: .
    edges: []
edges: []
`.trim();
    const specPath = path.join(tmpDir, "pod-mixed-spec.yaml");
    fs.writeFileSync(specPath, podSpecYaml);

    type PodInstantiateOutcome = Awaited<ReturnType<PodInstantiatorArg["instantiate"]>>;
    const mockPodInstantiator = {
      db,
      instantiate: vi.fn<PodInstantiatorArg["instantiate"]>(() => Promise.resolve(stubOf<PodInstantiateOutcome>({
        ok: true as const,
        result: {
          rigId: mintRigId("rig-mixed-1"),
          specName: "pod-mixed-rig",
          specVersion: "0.2",
          nodes: [
            { logicalId: mintLogicalId("dev.impl"), status: "launched" as const, sessionName: mintSessionName("dev-impl@pod-mixed-rig") },
            { logicalId: mintLogicalId("dev.qa"), status: "attention_required" as const, error: "trust_gate on qa", sessionName: mintSessionName("dev-qa@pod-mixed-rig"), evidence: "trust prompt visible" },
          ],
        },
      }))),
    };

    const orch = new BootstrapOrchestrator({ specFile: nodeBootstrapSpecFile, projectRigFiles: nodeProjectRigFiles,  runningNameFacts: new SqliteRunningNameFacts(db, db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), bundleIo, daemonVersion: getDaemonVersion, workspaceRepository: createNodeWorkspaceRepository(), preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")), host: fixedHostEnvironment(), settings: openSettingsStore(),
      inventory: inventoryOver(db), bundleInstallFacts: new SqliteBundleInstallFacts(db, inventoryOver(db)),
      ...bootstrapRunsOn(new BootstrapRepository(new SqliteBootstrapRecords(db))),
      runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: createMockExec({}), verifications: new SqliteRuntimeVerifications(db), hcHello }),
      probeRegistry: new RequirementsProbeRegistry(nodeRequirementsProbe(createMockExec({}))),
      installPlanner: new ExternalInstallPlanner(),
      installExecutor: new ExternalInstallExecutor({ exec: createMockExec({}), journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } }),
      packageInstallService: composePackageInstallService({
        packageRepo: new PackageRepository(db),
        installRepo: new InstallRepository(db),
        installEngine: new InstallEngine(new InstallRepository(db), realEngineFsOps()),
        installVerifier: new InstallVerifier(new InstallRepository(db), new PackageRepository(db), {
          readFile: (p) => fs.readFileSync(p, "utf-8"), exists: (p) => fs.existsSync(p),
        }),
      }),
      rigInstantiator: createMockInstantiator(),
      fsOps: realFsOps(),
      bundleSourceResolver: null,
      podInstantiator: stubOf<PodInstantiatorArg>(mockPodInstantiator),
    });

    const result = await orch.bootstrap({ mode: "apply", sourceRef: specPath, sourceKind: "rig_spec" });

    // BLOCKER-1: NOT "completed" when any node attention_required.
    expect(result.status).toBe("partial");
    expect(result.rigId).toBe("rig-mixed-1");
    const importStage = result.stages.find((s) => s.stage === "import_rig");
    expect(importStage).toBeDefined();
    expect(must(importStage).status).toBe("blocked");
    const detail = must(importStage).detail as { code: string; message: string; attentionNodes: { logicalId: string; sessionName: string; evidence?: string }[] };
    expect(detail.code).toBe("attention_required");
    expect(detail.message).toMatch(/inspect/i);
    expect(detail.message).not.toMatch(/approve and resume|NOT failed/);
    expect(detail.attentionNodes.length).toBe(1);
    expect(must(detail.attentionNodes[0]).logicalId).toBe("dev.qa");
    expect(must(detail.attentionNodes[0]).sessionName).toBe("dev-qa@pod-mixed-rig");
    expect(must(detail.attentionNodes[0]).evidence).toBe("trust prompt visible");
    const run = db.prepare("SELECT status, rig_id FROM bootstrap_runs WHERE id = ?")
      .get(result.runId) as { status: string; rig_id: string | null };
    expect(run).toEqual({ status: "partial", rig_id: "rig-mixed-1" });
  });

  it("OPR.0.3.2.CT BLOCKER-1: all-launched (no attention, no failed) → status=completed, import_rig=ok (no regression)", async () => {
    const podSpecYaml = `
version: "0.2"
name: pod-clean-rig
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: "local:agents/impl"
        profile: default
        runtime: claude-code
        cwd: .
    edges: []
edges: []
`.trim();
    const specPath = path.join(tmpDir, "pod-clean-spec.yaml");
    fs.writeFileSync(specPath, podSpecYaml);

    type PodInstantiateOutcome = Awaited<ReturnType<PodInstantiatorArg["instantiate"]>>;
    const mockPodInstantiator = {
      db,
      instantiate: vi.fn<PodInstantiatorArg["instantiate"]>(() => Promise.resolve(stubOf<PodInstantiateOutcome>({
        ok: true as const,
        result: {
          rigId: mintRigId("rig-clean-1"),
          specName: "pod-clean-rig",
          specVersion: "0.2",
          nodes: [{ logicalId: mintLogicalId("dev.impl"), status: "launched" as const, sessionName: mintSessionName("dev-impl@pod-clean-rig") }],
        },
      }))),
    };

    const orch = new BootstrapOrchestrator({ specFile: nodeBootstrapSpecFile, projectRigFiles: nodeProjectRigFiles,  runningNameFacts: new SqliteRunningNameFacts(db, db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), bundleIo, daemonVersion: getDaemonVersion, workspaceRepository: createNodeWorkspaceRepository(), preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")), host: fixedHostEnvironment(), settings: openSettingsStore(),
      inventory: inventoryOver(db), bundleInstallFacts: new SqliteBundleInstallFacts(db, inventoryOver(db)),
      ...bootstrapRunsOn(new BootstrapRepository(new SqliteBootstrapRecords(db))),
      runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: createMockExec({}), verifications: new SqliteRuntimeVerifications(db), hcHello }),
      probeRegistry: new RequirementsProbeRegistry(nodeRequirementsProbe(createMockExec({}))),
      installPlanner: new ExternalInstallPlanner(),
      installExecutor: new ExternalInstallExecutor({ exec: createMockExec({}), journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } }),
      packageInstallService: composePackageInstallService({
        packageRepo: new PackageRepository(db),
        installRepo: new InstallRepository(db),
        installEngine: new InstallEngine(new InstallRepository(db), realEngineFsOps()),
        installVerifier: new InstallVerifier(new InstallRepository(db), new PackageRepository(db), {
          readFile: (p) => fs.readFileSync(p, "utf-8"), exists: (p) => fs.existsSync(p),
        }),
      }),
      rigInstantiator: createMockInstantiator(),
      fsOps: realFsOps(),
      bundleSourceResolver: null,
      podInstantiator: stubOf<PodInstantiatorArg>(mockPodInstantiator),
    });

    const result = await orch.bootstrap({ mode: "apply", sourceRef: specPath, sourceKind: "rig_spec" });
    expect(result.status).toBe("completed");
    const importStage = result.stages.find((s) => s.stage === "import_rig");
    expect(must(importStage).status).toBe("ok");
  });

  it("OPR.0.3.2.CT BLOCKER-1: all-attention_required outcome → status=partial, import_rig=blocked, rigId preserved", async () => {
    const podSpecYaml = `
version: "0.2"
name: pod-all-attention-rig
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: "local:agents/impl"
        profile: default
        runtime: claude-code
        cwd: .
    edges: []
edges: []
`.trim();
    const specPath = path.join(tmpDir, "pod-all-attention-spec.yaml");
    fs.writeFileSync(specPath, podSpecYaml);

    // PodRigInstantiator returns the new attention_required outcome
    // (ok:false with rigId + attentionNodes) when ALL nodes are parked.
    type PodInstantiateOutcome = Awaited<ReturnType<PodInstantiatorArg["instantiate"]>>;
    const mockPodInstantiator = {
      db,
      instantiate: vi.fn<PodInstantiatorArg["instantiate"]>(() => Promise.resolve(stubOf<PodInstantiateOutcome>({
        ok: false as const,
        code: "attention_required" as const,
        message: "1 node requires attention before becoming interactive (rig parked, NOT failed; approve and resume to proceed).",
        rigId: mintRigId("rig-all-attention-1"),
        attentionNodes: [{ logicalId: mintLogicalId("dev.impl"), sessionName: mintSessionName("dev-impl@pod-all-attention-rig"), evidence: "trust prompt", reason: "trust_gate" }],
      }))),
    };

    const orch = new BootstrapOrchestrator({ specFile: nodeBootstrapSpecFile, projectRigFiles: nodeProjectRigFiles,  runningNameFacts: new SqliteRunningNameFacts(db, db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), bundleIo, daemonVersion: getDaemonVersion, workspaceRepository: createNodeWorkspaceRepository(), preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")), host: fixedHostEnvironment(), settings: openSettingsStore(),
      inventory: inventoryOver(db), bundleInstallFacts: new SqliteBundleInstallFacts(db, inventoryOver(db)),
      ...bootstrapRunsOn(new BootstrapRepository(new SqliteBootstrapRecords(db))),
      runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: createMockExec({}), verifications: new SqliteRuntimeVerifications(db), hcHello }),
      probeRegistry: new RequirementsProbeRegistry(nodeRequirementsProbe(createMockExec({}))),
      installPlanner: new ExternalInstallPlanner(),
      installExecutor: new ExternalInstallExecutor({ exec: createMockExec({}), journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } }),
      packageInstallService: composePackageInstallService({
        packageRepo: new PackageRepository(db),
        installRepo: new InstallRepository(db),
        installEngine: new InstallEngine(new InstallRepository(db), realEngineFsOps()),
        installVerifier: new InstallVerifier(new InstallRepository(db), new PackageRepository(db), {
          readFile: (p) => fs.readFileSync(p, "utf-8"), exists: (p) => fs.existsSync(p),
        }),
      }),
      rigInstantiator: createMockInstantiator(),
      fsOps: realFsOps(),
      bundleSourceResolver: null,
      podInstantiator: stubOf<PodInstantiatorArg>(mockPodInstantiator),
    });

    const result = await orch.bootstrap({ mode: "apply", sourceRef: specPath, sourceKind: "rig_spec" });
    expect(result.status).toBe("partial");
    expect(result.rigId).toBe("rig-all-attention-1");
    const importStage = result.stages.find((s) => s.stage === "import_rig");
    expect(must(importStage).status).toBe("blocked");
    const detail = must(importStage).detail as { code: string; attentionNodes: { logicalId: string }[] };
    expect(detail.code).toBe("attention_required");
    expect(detail.attentionNodes.length).toBe(1);
  });
});
