import { systemClock } from "../src/adapters/system-clock.js";
import { nodeProjectRigFiles } from "../src/adapters/node-project-rig-files.js";
import { bootstrapRunsOn } from "./helpers/bootstrap-runs.js";
import { bootstrapOrchestratorDeps } from "./helpers/bootstrap-orchestrator-deps.js";
import { SqliteBundleInstallFacts } from "../src/adapters/sqlite-bundle-install-facts.js";
import { composeNodeLauncher, composeStartupOrchestrator } from "../src/adapters/sqlite-lifecycle-a-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { nodeCwdFs } from "../src/adapters/node-cwd-fs.js";
import { nodeCodexSeatHomeFs } from "../src/adapters/node-codex-seat-home-fs.js";
import { SqliteStartupContextWriter } from "../src/adapters/sqlite-startup-context.js";
import { nodeSpecLibraryFiles } from "../src/adapters/node-spec-library-files.js";
import { SqliteRunningNameFacts } from "../src/adapters/sqlite-running-name-facts.js";
import { withSeatEffortReads } from "./helpers/seat-effort-reads.js";
import { SqliteAppliedLaunchObservations } from "../src/adapters/sqlite-applied-launch-observations.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
// OF-32 stage 1: a rig records where its spec came from, in the spelling the operator chose. A spec library link
// keeps its link path (the release it points at can move); the launch itself still runs from the real file
// (68bbb9e6), so this record changes nothing about first launch.
import { getDaemonVersion } from "../src/adapters/node-daemon-version.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { specSourceTrustOf } from "../src/domain/recorded-spec-source-judge.js";
import { nodeGuardedReadOps, nodeSpecSourceFiles } from "../src/adapters/node-guarded-file-reader.js";
import { TMP_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { rigSpecSourceSchema } from "../src/db/migrations/111_rig_spec_source.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { podRigInstantiatorOverSqlite } from "./helpers/pod-instantiator.js";
import { BootstrapOrchestrator } from "../src/domain/bootstrap-orchestrator.js";
import { BootstrapRepository } from "../src/domain/bootstrap-repository.js";
import { SqliteBootstrapRecords } from "../src/adapters/sqlite-bootstrap-records.js";
import { SpecLibraryService } from "../src/domain/spec-library-service.js";
import { SpecReviewService } from "../src/domain/spec-review-service.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { NODE_CATALOG_GIT_READS } from "../src/adapters/skill-catalog-git-reads.js";
import { NODE_CATALOG_TREE_READS } from "../src/adapters/skill-catalog-tree-reads.js";
import { fixedHostEnvironment, testSharedDocsRigsRoot } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { createNodePreflightExec } from "../src/adapters/node-preflight-exec.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { NODE_PATH_JUDGE_IO } from "./helpers/node-path-judge-io.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { testLaunchGenerations } from "./helpers/launch-generations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { nodeRuntimeProbeExec } from "../src/adapters/node-runtime-probe-failure.js";
import { nodeBootstrapSpecFile } from "../src/adapters/node-bootstrap-spec-file.js";
import { must } from "./helpers/must.js";

const POD_SPEC = `version: "0.2"
name: team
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
`;
const AGENT = `name: impl\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []\n`;

const dirs: string[] = [];
function tmp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  dirs.push(dir);
  return dir;
}
afterEach(() => { for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

/** A release folder holding the rig and its agent, and a library folder that reaches it through a link. */
function linkedRelease() {
  const root = tmp("of32-src-");
  const release = path.join(root, "release-a", "rigs", "team");
  fs.mkdirSync(path.join(release, "agents", "impl"), { recursive: true });
  fs.writeFileSync(path.join(release, "rig.yaml"), POD_SPEC);
  fs.writeFileSync(path.join(release, "agents", "impl", "agent.yaml"), AGENT);
  const library = path.join(root, "library");
  fs.mkdirSync(library);
  fs.symlinkSync(release, path.join(library, "team"));
  return { root, release, library, realSpec: path.join(release, "rig.yaml"), linkSpec: path.join(library, "team", "rig.yaml") };
}

describe("OF-32 rigs.spec_source_path", () => {
  it("an upgraded database records nothing for an existing rig, and a recorded source survives reopen", () => {
    const dir = tmp("of32-db-");
    const file = path.join(dir, "state.sqlite");
    let db = createDb(file);
    try {
      migrate(db, ALL_MIGRATIONS.filter((m) => m.name !== rigSpecSourceSchema.name));
      const old = new RigRepository(new SqliteRigRepositoryRecords(db)).createRig("before");
      migrate(db, ALL_MIGRATIONS);
      migrate(db, ALL_MIGRATIONS);
      const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
      expect(repo.getRigSpecSource(old.id)).toBeNull();
      const recorded = repo.createRig("after");
      repo.setRigSpecSource(recorded.id, "/library/team/rig.yaml");
      db.close();
      db = createDb(file);
      const reopened = new RigRepository(new SqliteRigRepositoryRecords(db));
      expect(reopened.getRigSpecSource(old.id)).toBeNull();
      expect(reopened.getRigSpecSource(recorded.id)).toBe("/library/team/rig.yaml");
    } finally { db.close(); }
  });
});

describe("OF-32 PodRigInstantiator records the spec source when it creates the rig", () => {
  function setup() {
    const db = createFullTestDb();
    const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const tmux = stubOf<TmuxAdapter>({
      createSession: vi.fn(() => Promise.resolve({ ok: true as const })),
      killSession: vi.fn(() => Promise.resolve({ ok: true as const })),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: vi.fn(() => Promise.resolve({ ok: true as const })),
      hasSession: vi.fn(() => Promise.resolve(true)),
      listSessions: vi.fn(() => Promise.resolve([])),
      listWindows: vi.fn(() => Promise.resolve([])),
      listPanes: vi.fn(() => Promise.resolve([])),
      get submitInput() { return submitAlias(this); },
      sendKeys: vi.fn(() => Promise.resolve({ ok: true as const })),
    });
    const adapter: RuntimeAdapter = {
      runtime: "claude-code",
      listInstalled: vi.fn(() => Promise.resolve([])),
      project: vi.fn(() => Promise.resolve({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(() => Promise.resolve({ delivered: 0, failed: [] })),
      checkReady: vi.fn(() => Promise.resolve({ ready: true })),
      launchHarness: vi.fn(() => Promise.resolve({ ok: true as const })),
    };
    const inst = podRigInstantiatorOverSqlite(withSeatEffortReads(stubOf<Parameters<typeof podRigInstantiatorOverSqlite>[0]>({ env: process.env, host: fixedHostEnvironment(),
    catalogPathJudgeIo: NODE_PATH_JUDGE_IO, catalogGitReads: NODE_CATALOG_GIT_READS, catalogTreeReads: NODE_CATALOG_TREE_READS,
      db, inventory: inventoryOver(db), composedRigRepo, podRepo: new SqlitePodRepository(db), sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus,
      nodeLauncher: composeNodeLauncher(composeRigRepository(db), { cwdFs: nodeCwdFs, projectRigFiles: nodeProjectRigFiles, seatWriter: new SqliteSeatWriter(db, sessionRegistry), launchGenerations: testLaunchGenerations(db), host: fixedHostEnvironment(), credentialFiles: TMP_CREDENTIAL_FILES, codexSeatHomeFs: nodeCodexSeatHomeFs, sessionRegistry, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux, db }),
      startupOrchestrator: composeStartupOrchestrator(composeRigRepository(db), { clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, db, launchObservations: new SqliteAppliedLaunchObservations(db), seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), nativePermissions: new NativePermissionStore(new SqliteNativePermissionRecords(db)), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), guardedRead: nodeGuardedReadOps, startupContext: new SqliteStartupContextWriter(db), sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter: tmux }),
      fsOps: stubOf<NonNullable<Parameters<typeof podRigInstantiatorOverSqlite>[0]["fsOps"]>>({ readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p), guardedRead: nodeGuardedReadOps }),
      specSourceTrust: specSourceTrustOf(nodeSpecSourceFiles, { io: NODE_PATH_JUDGE_IO }, testSharedDocsRigsRoot),
      adapters: { "claude-code": adapter },
      tmuxAdapter: tmux,
    })));
    return { db, rigRepo, inst };
  }

  it("stores the given source on the new rig, and nothing when none is given", async () => {
    const { release } = linkedRelease();
    const { db, rigRepo, inst } = setup();
    try {
      const recorded = await inst.instantiate(POD_SPEC, release, { specSourcePath: "/library/team/rig.yaml" });
      expect(recorded.ok, JSON.stringify(recorded)).toBe(true);
      const unrecorded = await inst.instantiate(POD_SPEC.replace("name: team", "name: other"), release);
      expect(unrecorded.ok, JSON.stringify(unrecorded)).toBe(true);
      if (!recorded.ok || !unrecorded.ok) return;
      expect(rigRepo.getRigSpecSource(recorded.result.rigId)).toBe("/library/team/rig.yaml");
      expect(rigRepo.getRigSpecSource(unrecorded.result.rigId)).toBeNull();
    } finally { db.close(); }
  });
});

describe("OF-32 bootstrap chooses the spelling a rig records", () => {
  async function bootstrapWith(sourceRef: string, specSourceRef?: string) {
    const db = createFullTestDb();
    type BootDeps = ConstructorParameters<typeof BootstrapOrchestrator>[0];
    const instantiate = vi.fn<NonNullable<BootDeps["podInstantiator"]>["instantiate"]>(() => Promise.resolve().then(() => ({ ok: true as const, result: { rigId: mintRigId("rig-1"), specName: "team", specVersion: "0.2", nodes: [] } })));
    const orch = new BootstrapOrchestrator(bootstrapOrchestratorDeps(
      { bundleInstallFacts: new SqliteBundleInstallFacts(db, inventoryOver(db)) },
      { specFile: nodeBootstrapSpecFile, runningNameFacts: new SqliteRunningNameFacts(db, db), daemonVersion: getDaemonVersion, workspaceRepository: createNodeWorkspaceRepository(), preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")),
        inventory: inventoryOver(db), rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)),
        ...bootstrapRunsOn(new BootstrapRepository(new SqliteBootstrapRecords(db))),
        // Only the pod-aware apply path runs; these satisfy the constructor's same-handle checks.
        runtimeVerifier: stubOf<BootDeps["runtimeVerifier"]>({}), installExecutor: stubOf<BootDeps["installExecutor"]>({}), packageInstallService: stubOf<BootDeps["packageInstallService"]>({}),
        fsOps: { readFile: (p: string) => fs.readFileSync(p, "utf-8"), exists: (p: string) => fs.existsSync(p) },
        bundleIo: stubOf<BootDeps["bundleIo"]>({ reader: stubOf<BootDeps["bundleIo"]["reader"]>({ nativeRealPath: (p: string) => fs.realpathSync.native(p) }) }),
        podInstantiator: stubOf<NonNullable<BootDeps["podInstantiator"]>>({ instantiate }),
      },
    ));
    try {
      const result = await orch.bootstrap({ mode: "apply", sourceRef, ...(specSourceRef ? { specSourceRef } : {}) });
      expect(result.status, JSON.stringify(result)).toBe("completed");
      expect(instantiate).toHaveBeenCalledTimes(1);
      const opts = (instantiate.mock.calls[0] as unknown[])[2] as { specSourcePath?: string };
      return { rigRoot: (instantiate.mock.calls[0] as unknown[])[1], specSourcePath: opts.specSourcePath };
    } finally { db.close(); }
  }

  it("records the library link when it names the very file being launched, and launches from the real folder", async () => {
    const { realSpec, linkSpec, release } = linkedRelease();
    const seen = await bootstrapWith(realSpec, linkSpec);
    expect(seen.specSourcePath).toBe(linkSpec);
    // The launch itself is unchanged: relative refs still resolve beside the real file.
    expect(seen.rigRoot).toBe(release);
  });

  it("records the launched path when no other spelling is given", async () => {
    const { realSpec } = linkedRelease();
    expect((await bootstrapWith(realSpec)).specSourcePath).toBe(realSpec);
  });

  it("refuses to record a spelling that names a different file", async () => {
    const { realSpec, root } = linkedRelease();
    const elsewhere = path.join(root, "elsewhere.yaml");
    fs.writeFileSync(elsewhere, POD_SPEC);
    expect((await bootstrapWith(realSpec, elsewhere)).specSourcePath).toBe(realSpec);
  });
});

describe("OF-32 spec library exposes the link path of a linked spec", () => {
  it("a spec reached through a link carries its link path; an unlinked spec carries none", () => {
    const { library, linkSpec, realSpec } = linkedRelease();
    const plainDir = path.join(library, "plain");
    fs.mkdirSync(plainDir);
    fs.writeFileSync(path.join(plainDir, "rig.yaml"), POD_SPEC.replace("name: team", "name: plain"));
    const lib = new SpecLibraryService({ files: nodeSpecLibraryFiles, guardedRead: nodeGuardedReadOps, roots: [{ path: library, sourceType: "user_file" }], specReviewService: new SpecReviewService() });
    lib.scan();
    const byName = new Map(lib.list({ kind: "rig" }).map((e) => [e.name, e]));
    expect(byName.get("team")).toMatchObject({ sourcePath: realSpec, linkPath: linkSpec });
    expect(byName.get("plain")?.sourcePath).toBe(path.join(plainDir, "rig.yaml"));
    expect(byName.get("plain")).not.toHaveProperty("linkPath");
  });
});

describe("OF-32 POST /api/up forwards the operator's spelling to bootstrap", () => {
  it.each([[{ specSourceRef: "/library/team/rig.yaml" }, "/library/team/rig.yaml"], [{}, undefined], [{ specSourceRef: "" }, undefined]] as const)(
    "body %j reaches bootstrap as specSourceRef %s", async (extra, expected) => {
      const { realSpec } = linkedRelease();
      const db = createFullTestDb();
      const setup = createTestApp(db, {
        upRouterFsOps: {
          exists: (p: string) => fs.existsSync(p),
          readFile: (p: string) => fs.readFileSync(p, "utf-8"),
          readHead: (p: string, n: number) => {
            const fd = fs.openSync(p, "r");
            try { const buf = Buffer.alloc(n); return buf.subarray(0, fs.readSync(fd, buf, 0, n, 0)); } finally { fs.closeSync(fd); }
          },
        },
      });
      const seen: Parameters<typeof orch.bootstrap>[0][] = [];
      const orch = setup.bootstrapOrchestrator;
      orch.bootstrap = (opts) => {
        seen.push(opts);
        return Promise.resolve({ runId: "r", status: "failed", stages: [], errors: ["stop here"], warnings: [] });
      };
      try {
        await setup.app.request("/api/up", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sourceRef: realSpec, ...extra }),
        });
        expect(seen).toHaveLength(1);
        expect(must(seen[0]).specSourceRef).toBe(expected);
      } finally { db.close(); }
    });
});
