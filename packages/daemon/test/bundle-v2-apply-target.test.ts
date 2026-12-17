import { systemClock } from "../src/adapters/system-clock.js";
import { nodeRequirementsProbe } from "../src/adapters/node-requirements-probe.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { bootstrapRunsOn } from "./helpers/bootstrap-runs.js";
import { SqliteRunningNameFacts } from "../src/adapters/sqlite-running-name-facts.js";
import { SqliteRuntimeVerifications } from "../src/adapters/sqlite-runtime-verifications.js";
// v2 (pod-aware) .rigbundle apply: the launch root must outlive the extraction.
//
// Goes through the real BootstrapOrchestrator + real PodBundleSourceResolver
// with real temp-filesystem effects. Only the launch itself (PodRigInstantiator)
// is faked: it records the rigRoot / cwdOverride it was handed and resolves the
// member cwd with the real resolveLaunchCwd, exactly as the real instantiator does.
import { getDaemonVersion } from "../src/adapters/node-daemon-version.js";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Hono } from "hono";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { BootstrapOrchestrator } from "../src/domain/bootstrap-orchestrator.js";
import { bootstrapRoutes } from "../src/routes/bootstrap.js";
import { BootstrapRepository } from "../src/domain/bootstrap-repository.js";
import { SqliteBootstrapRecords } from "../src/adapters/sqlite-bootstrap-records.js";
import { RuntimeVerifier } from "../src/domain/runtime-verifier.js";
import { RequirementsProbeRegistry } from "../src/domain/requirements-probe.js";
import { ExternalInstallPlanner } from "../src/domain/external-install-planner.js";
import { ExternalInstallExecutor } from "../src/domain/external-install-executor.js";
import { sqliteExternalInstallJournal } from "../src/adapters/sqlite-external-install-journal.js";
import { SqlitePackageRepository as PackageRepository } from "../src/adapters/sqlite-package-repository.js";
import { composePackageInstallService, SqliteInstallRepository as InstallRepository } from "../src/adapters/sqlite-install-repository.js";
import { InstallEngine } from "../src/domain/install-engine.js";
import { InstallVerifier } from "../src/domain/install-verifier.js";
import { PodBundleSourceResolver, LegacyBundleSourceResolver } from "../src/domain/bundle/bundle-source-resolver.js";
import { bundleIo, pack, resolverIo } from "./helpers/bundle-io.js";
import { computeIntegrity } from "../src/domain/bundle/bundle-integrity.js";
import { resolveLaunchCwd } from "../src/domain/cwd-resolution.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import type { ExecFn } from "../src/adapters/tmux.js";
import type { FsOps } from "../src/domain/bundle/package-resolver.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { createNodePreflightExec } from "../src/adapters/node-preflight-exec.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteBundleInstallFacts } from "../src/adapters/sqlite-bundle-install-facts.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { nodeRuntimeProbeExec } from "../src/adapters/node-runtime-probe-failure.js";
import { nodeBootstrapSpecFile } from "../src/adapters/node-bootstrap-spec-file.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { must } from "./helpers/must.js";

type BootstrapOrchestratorDeps = ConstructorParameters<typeof BootstrapOrchestrator>[0];

const RIG_YAML = `
version: "0.2"
name: lifetime-rig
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

const AGENT_YAML = `name: impl\nversion: "1.0"\nprofiles:\n  default: {}\n`;

const noExec: ExecFn = vi.fn(() => Promise.reject(new Error("no native exec in this test")));

function walk(dir: string): string[] {
  const out: string[] = [];
  (function w(d: string, pre: string) {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const rel = pre ? `${pre}/${e.name}` : e.name;
      if (e.isDirectory()) w(path.join(d, e.name), rel); else out.push(rel);
    }
  })(dir, "");
  return out;
}

function realFsOps(): FsOps {
  return {
    readFile: (p) => fs.readFileSync(p, "utf-8"),
    exists: (p) => fs.existsSync(p),
    listFiles: (d) => walk(d),
  };
}

async function buildV2Bundle(workDir: string): Promise<string> {
  const staging = path.join(workDir, "staging");
  fs.mkdirSync(path.join(staging, "agents", "impl"), { recursive: true });
  fs.writeFileSync(path.join(staging, "rig.yaml"), RIG_YAML);
  fs.writeFileSync(path.join(staging, "agents", "impl", "agent.yaml"), AGENT_YAML);
  const integrity = computeIntegrity(staging, {
    readFile: (p: string) => fs.readFileSync(p, "utf-8"),
    readFileBuffer: (p: string) => fs.readFileSync(p),
    writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); },
    exists: (p: string) => fs.existsSync(p),
    walkFiles: (d: string) => walk(d),
  });
  const integrityYaml = `  algorithm: ${integrity.algorithm}\n  files:\n` +
    Object.entries(integrity.files).map(([k, v]) => `    ${k}: ${v}`).join("\n");
  fs.writeFileSync(path.join(staging, "bundle.yaml"), `schema_version: 2
name: lifetime
version: "0.1.0"
created_at: "2026-09-29T00:00:00Z"
rig_spec: rig.yaml
agents:
  - name: impl
    version: "1.0"
    path: agents/impl
    original_ref: "local:agents/impl"
    hash: "${"0".repeat(64)}"
    import_entries: []
integrity:
${integrityYaml}
`);
  const bundlePath = path.join(workDir, "lifetime.rigbundle");
  await pack(staging, bundlePath);
  return bundlePath;
}

interface LaunchRecord { rigRoot: string; cwd: string; agentYaml: string; agentYamlExistedAtLaunch: boolean }

describe("v2 bundle apply: launch root lifetime and --target", () => {
  let db: Database.Database;
  let workDir: string;
  let bundlePath: string;
  let launches: LaunchRecord[];
  let instantiateMock: ReturnType<typeof vi.fn<NonNullable<BootstrapOrchestratorDeps["podInstantiator"]>["instantiate"]>>;
  let podInstantiator: NonNullable<BootstrapOrchestratorDeps["podInstantiator"]>;

  beforeEach(async () => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "bundle-lifetime-"));
    bundlePath = await buildV2Bundle(workDir);
    launches = [];
    instantiateMock = vi.fn<NonNullable<BootstrapOrchestratorDeps["podInstantiator"]>["instantiate"]>((_yaml, rigRoot, opts) => {
      const agentYaml = path.join(rigRoot, "agents", "impl", "agent.yaml");
      launches.push({
        rigRoot,
        cwd: resolveLaunchCwd(".", rigRoot, fixedHostEnvironment(), opts?.cwdOverride),
        agentYaml,
        agentYamlExistedAtLaunch: fs.existsSync(agentYaml),
      });
      return Promise.resolve({ ok: true as const, result: { rigId: mintRigId("rig-1"), specName: "lifetime-rig", specVersion: "0.2", nodes: [{ logicalId: mintLogicalId("dev.impl"), status: "launched" as const }] } });
    });
    podInstantiator = stubOf<NonNullable<BootstrapOrchestratorDeps["podInstantiator"]>>({
      instantiate: instantiateMock,
      catalogJudge: () => stubOf<ReturnType<NonNullable<BootstrapOrchestratorDeps["podInstantiator"]>["catalogJudge"]>>({
        catalogTreeReads: NODE_CATALOG_TREE_READS,
      }),
      runtimePorts: () => ({
        fsOps: stubOf<ReturnType<NonNullable<BootstrapOrchestratorDeps["podInstantiator"]>["runtimePorts"]>["fsOps"]>(realFsOps()),
      }),
    });
  });

  afterEach(() => {
    db.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  function orchestrator(overrides?: Partial<BootstrapOrchestratorDeps>): BootstrapOrchestrator {
    return new BootstrapOrchestrator({ specFile: nodeBootstrapSpecFile, projectRigFiles: nodeProjectRigFiles,  runningNameFacts: new SqliteRunningNameFacts(db, db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), bundleIo, daemonVersion: getDaemonVersion, workspaceRepository: createNodeWorkspaceRepository(), preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")), host: fixedHostEnvironment(),
      inventory: inventoryOver(db), bundleInstallFacts: new SqliteBundleInstallFacts(db, inventoryOver(db)),
      ...bootstrapRunsOn(new BootstrapRepository(new SqliteBootstrapRecords(db))),
      runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: noExec, verifications: new SqliteRuntimeVerifications(db) }),
      probeRegistry: new RequirementsProbeRegistry(nodeRequirementsProbe(noExec)),
      installPlanner: new ExternalInstallPlanner(),
      installExecutor: new ExternalInstallExecutor({ exec: noExec, journal: sqliteExternalInstallJournal(db), monotonicClock: { nowMs: () => 0 } }),
      packageInstallService: composePackageInstallService({
        packageRepo: new PackageRepository(db),
        installRepo: new InstallRepository(db),
        installEngine: new InstallEngine(new InstallRepository(db), {
          readFile: (p: string) => fs.readFileSync(p, "utf-8"),
          writeFile: (p: string, c: string) => { fs.writeFileSync(p, c, "utf-8"); },
          exists: (p: string) => fs.existsSync(p),
          mkdirp: (p: string) => fs.mkdirSync(p, { recursive: true }),
          copyFile: (s: string, d: string) => { fs.copyFileSync(s, d); },
          deleteFile: (p: string) => { fs.unlinkSync(p); },
        }),
        installVerifier: new InstallVerifier(new InstallRepository(db), new PackageRepository(db), {
          readFile: (p) => fs.readFileSync(p, "utf-8"), exists: (p) => fs.existsSync(p),
        }),
      }),
      rigInstantiator: stubOf<BootstrapOrchestratorDeps["rigInstantiator"]>({ instantiate: vi.fn() }),
      fsOps: realFsOps(),
      bundleSourceResolver: new LegacyBundleSourceResolver({ host: fixedHostEnvironment(), fsOps: realFsOps(), ...resolverIo, clock: systemClock }),
      podBundleSourceResolver: new PodBundleSourceResolver({ host: fixedHostEnvironment(), ...resolverIo }),
      podInstantiator,
      ...overrides,
    });
  }

  it("apply with targetRoot launches from the target, and the cwd + agent refs survive extraction cleanup", async () => {
    const target = path.join(workDir, "project");
    fs.mkdirSync(target);

    const result = await orchestrator().bootstrap({ mode: "apply", sourceRef: bundlePath, sourceKind: "rig_bundle", targetRoot: target });

    expect(result.status).toBe("completed");
    expect(launches).toHaveLength(1);
    const launch = must(launches[0]);
    console.log(`[lifetime] targetRoot=${target}`);
    console.log(`[lifetime] rigRoot handed to instantiate=${launch.rigRoot}`);
    console.log(`[lifetime] resolved member cwd (cwd: ".")=${launch.cwd} exists-after-bootstrap=${String(fs.existsSync(launch.cwd))}`);
    console.log(`[lifetime] agent.yaml ${launch.agentYaml} existed-at-launch=${String(launch.agentYamlExistedAtLaunch)} exists-after-bootstrap=${String(fs.existsSync(launch.agentYaml))}`);

    expect(launch.agentYamlExistedAtLaunch).toBe(true);
    // --target is honored: the launch root is the target, not a temp extraction dir
    expect(fs.realpathSync(launch.rigRoot)).toBe(fs.realpathSync(target));
    // Lifetime: after bootstrap returned (extraction cleaned up), everything the rig points at still exists
    expect(fs.existsSync(launch.cwd)).toBe(true);
    expect(fs.existsSync(launch.agentYaml)).toBe(true);
    expect(fs.readFileSync(path.join(target, "rig.yaml"), "utf-8")).toBe(RIG_YAML);
    expect(fs.existsSync(path.join(target, "bundle.yaml"))).toBe(true);
  });

  it("re-applying the same bundle into the same target is allowed (identical content)", async () => {
    const target = path.join(workDir, "project");
    const first = await orchestrator().bootstrap({ mode: "apply", sourceRef: bundlePath, sourceKind: "rig_bundle", targetRoot: target });
    expect(first.status).toBe("completed");
    const second = await orchestrator().bootstrap({ mode: "apply", sourceRef: bundlePath, sourceKind: "rig_bundle", targetRoot: target });
    expect(second.status).toBe("completed");
    expect(fs.existsSync(path.join(target, "agents", "impl", "agent.yaml"))).toBe(true);
  });

  it("refuses a target holding different content at a bundle path, writes nothing, and does not launch", async () => {
    const target = path.join(workDir, "project");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "rig.yaml"), "name: someone-elses-rig\n");

    const result = await orchestrator().bootstrap({ mode: "apply", sourceRef: bundlePath, sourceKind: "rig_bundle", targetRoot: target });

    expect(result.status).toBe("failed");
    expect(result.errors.join("\n")).toMatch(/rig\.yaml/);
    expect(instantiateMock).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(target, "rig.yaml"), "utf-8")).toBe("name: someone-elses-rig\n");
    expect(fs.existsSync(path.join(target, "agents"))).toBe(false);
    expect(fs.existsSync(path.join(target, "bundle.yaml"))).toBe(false);
  });

  it("control: explicit cwdOverride still wins for the launch cwd", async () => {
    const target = path.join(workDir, "project");
    const explicit = path.join(workDir, "explicit-cwd");
    fs.mkdirSync(explicit);

    const result = await orchestrator().bootstrap({ mode: "apply", sourceRef: bundlePath, sourceKind: "rig_bundle", targetRoot: target, cwdOverride: explicit });

    expect(result.status).toBe("completed");
    expect(must(launches[0]).cwd).toBe(explicit);
    expect(fs.existsSync(must(launches[0]).cwd)).toBe(true);
  });

  it("workspaces-pocg.41 (F604): apply of rig_bundle without targetRoot fails with target_root_required and launches nothing", async () => {
    for (const missingTarget of [undefined, "", "   "]) {
      const result = await orchestrator().bootstrap({
        mode: "apply",
        sourceRef: bundlePath,
        sourceKind: "rig_bundle",
        targetRoot: missingTarget,
      });
      expect(result.status).toBe("failed");
      const failedStage = result.stages.find((s) => s.stage === "resolve_spec" && s.status === "failed");
      expect(failedStage?.detail).toMatchObject({ code: "target_root_required" });
      expect(result.errors.join("\n")).toContain("targetRoot");
      expect(instantiateMock).not.toHaveBeenCalled();
    }
  });

  it("workspaces-pocg.41 (F604): POST /api/bootstrap/apply of rig_bundle without targetRoot returns 400 target_root_required and launches nothing", async () => {
    const orch = orchestrator();
    const bootstrapRepo = new BootstrapRepository(new SqliteBootstrapRecords(db));
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("bootstrapOrchestrator", orch);
      c.set("bootstrapRepo", bootstrapRepo);
      await next();
    });
    app.route("/api/bootstrap", bootstrapRoutes);

    const res = await app.request("/api/bootstrap/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: bundlePath, sourceKind: "rig_bundle" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { status: string; stages: { stage: string; status: string; detail?: { code?: string } }[] };
    expect(body.status).toBe("failed");
    expect(body.stages.find((s) => s.stage === "resolve_spec" && s.status === "failed")?.detail?.code).toBe("target_root_required");
    expect(instantiateMock).not.toHaveBeenCalled();

    // Positive control: supplying targetRoot on POST /api/bootstrap/apply forwards it and launches from the target.
    const target = path.join(workDir, "bootstrap-route-target");
    const okRes = await app.request("/api/bootstrap/apply", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sourceRef: bundlePath, sourceKind: "rig_bundle", targetRoot: target }),
    });
    expect(okRes.status).toBe(201);
    expect(launches).toHaveLength(1);
    expect(fs.realpathSync(must(launches[0]).rigRoot)).toBe(fs.realpathSync(target));
  });

  it("workspaces-pocg.41 (F604): legacy v1 rig_bundle apply without targetRoot fails with target_root_required and cleans up temp dir", async () => {
    const v1TempDir = path.join(workDir, "v1-extracted");
    fs.mkdirSync(v1TempDir, { recursive: true });
    const v1SpecPath = path.join(v1TempDir, "rig.yaml");
    fs.writeFileSync(v1SpecPath, "schema_version: 1\nname: legacy-rig\nversion: \"1.0\"\nnodes:\n  - id: lead\n    runtime: claude-code\nedges: []\n");
    const cleanup = vi.fn();
    const rigInstantiate = vi.fn();
    type V1Resolved = Awaited<ReturnType<NonNullable<BootstrapOrchestratorDeps["bundleSourceResolver"]>["resolve"]>>;
    const orch = orchestrator({
      bundleSourceResolver: stubOf<NonNullable<BootstrapOrchestratorDeps["bundleSourceResolver"]>>({
        resolve: vi.fn(() => Promise.resolve(stubOf<V1Resolved>({
          tempDir: v1TempDir,
          specPath: v1SpecPath,
          manifest: stubOf<V1Resolved["manifest"]>({ schemaVersion: 1, name: "legacy", version: "0.1.0", rigSpec: "rig.yaml" }),
          resolvedPackages: [],
          packageRefMap: {},
        }))),
        cleanup,
      }),
      rigInstantiator: stubOf<BootstrapOrchestratorDeps["rigInstantiator"]>({ instantiate: rigInstantiate }),
    });

    const result = await orch.bootstrap({
      mode: "apply",
      sourceRef: path.join(workDir, "legacy.rigbundle"),
      sourceKind: "rig_bundle",
    });

    expect(result.status).toBe("failed");
    const failedStage = result.stages.find((s) => s.stage === "resolve_spec" && s.status === "failed");
    expect(failedStage?.detail).toMatchObject({ code: "target_root_required" });
    expect(rigInstantiate).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledWith(v1TempDir);
  });

  it("workspaces-pocg.41 (F604) control: plan mode for rig_bundle without targetRoot resolves the bundle without target_root_required", async () => {
    const result = await orchestrator({
      preflightExec: nodeRuntimeProbeExec(() => Promise.resolve("2.0.0")),
    }).bootstrap({
      mode: "plan",
      sourceRef: bundlePath,
      sourceKind: "rig_bundle",
    });
    const resolveStages = result.stages.filter((s) => s.stage === "resolve_spec");
    expect(resolveStages.length).toBeGreaterThan(0);
    expect(resolveStages.every((s) => s.status === "ok")).toBe(true);
    expect(result.stages.some((s) => s.stage === "preflight")).toBe(true);
    expect(instantiateMock).not.toHaveBeenCalled();
  });
});
