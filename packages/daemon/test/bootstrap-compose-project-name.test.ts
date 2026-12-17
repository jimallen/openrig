import { systemClock } from "../src/adapters/system-clock.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { bootstrapOrchestratorDeps } from "./helpers/bootstrap-orchestrator-deps.js";
import { SqliteBundleInstallFacts } from "../src/adapters/sqlite-bundle-install-facts.js";
import { SqliteRunningNameFacts } from "../src/adapters/sqlite-running-name-facts.js";
import { describe, expect, it, vi } from "vitest";
import { getDaemonVersion } from "../src/adapters/node-daemon-version.js";
import { BootstrapOrchestrator } from "../src/domain/bootstrap-orchestrator.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { deriveComposeProjectName } from "../src/domain/compose-project-name.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { ServiceOrchestrator } from "../src/domain/service-orchestrator.js";
import { ComposeServicesAdapter } from "../src/adapters/compose-services-adapter.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { parseInstant } from "../src/domain/time-values.js";
import { createNodePreflightExec } from "../src/adapters/node-preflight-exec.js";
import { createNodeWorkspaceRepository } from "../src/adapters/node-workspace-repository.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteRuntimeVerifications } from "../src/adapters/sqlite-runtime-verifications.js";
import { RuntimeVerifier } from "../src/domain/runtime-verifier.js";
import { nodeRuntimeProbeExec } from "../src/adapters/node-runtime-probe-failure.js";
import { nodeBootstrapSpecFile } from "../src/adapters/node-bootstrap-spec-file.js";
import { must } from "./helpers/must.js";

type PrelaunchHook = (rigId: string, replacedRigIds?: readonly string[]) => Promise<{ ok: boolean; code?: string; message?: string }>;
type ServiceHookFn = (
  yaml: string, root: string, stages: unknown[], errors: string[],
) => Promise<PrelaunchHook | undefined>;
function getBuildServicePrelaunchHook(orchestrator: BootstrapOrchestrator): ServiceHookFn {
  const fn = Reflect.get(orchestrator, "buildServicePrelaunchHook") as ServiceHookFn;
  return (yaml, root, stages, errors) => fn.call(orchestrator, yaml, root, stages, errors);
}

describe("bootstrap Compose project identity", () => {
  it.each(["success", "failure", "explicit", "ambiguous"])("uses exact predecessors and protects retained projects (%s)", async (scenario) => {
    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const commands: string[] = [];
      const adapter = new ComposeServicesAdapter(cmd => Promise.resolve().then(() => {
        commands.push(cmd);
        if (scenario === "failure" && cmd.includes("up -d")) throw new Error("test boot failure");
        return "";
      }));
      const serviceOrchestrator = new ServiceOrchestrator({ clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, rigRepo, composeAdapter: adapter });
      const orchestrator = new BootstrapOrchestrator(bootstrapOrchestratorDeps(
        { bundleInstallFacts: new SqliteBundleInstallFacts(db, inventoryOver(db)) },
        { specFile: nodeBootstrapSpecFile, runningNameFacts: new SqliteRunningNameFacts(db, db), daemonVersion: getDaemonVersion, workspaceRepository: createNodeWorkspaceRepository(), preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")),
          inventory: inventoryOver(db), rigRepo, serviceOrchestrator, bootstrapRepo: stubOf<ConstructorParameters<typeof BootstrapOrchestrator>[0]["bootstrapRepo"]>({}),
          runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: () => Promise.resolve(""), verifications: new SqliteRuntimeVerifications(db) }), installExecutor: stubOf<ConstructorParameters<typeof BootstrapOrchestrator>[0]["installExecutor"]>({}), packageInstallService: stubOf<ConstructorParameters<typeof BootstrapOrchestrator>[0]["packageInstallService"]>({}),
        },
      ));
      const store = (id: string, projectName: string) => rigRepo.setServicesRecord(mintRigId(id), {
        kind: "compose", specJson: JSON.stringify({ kind: "compose", composeFile: "compose.yaml", projectName }),
        rigRoot: process.cwd(), composeFile: "compose.yaml", projectName,
      });
      const historical = rigRepo.createRig("demo-rig");
      store(historical.id, "unrelated-old-project");
      rigRepo.archiveRig(historical.id);
      const predecessor = rigRepo.createRig("demo-rig");
      store(predecessor.id, "legacy-project");
      rigRepo.archiveRig(predecessor.id);
      const replaced = [predecessor.id];
      if (scenario === "ambiguous") {
        const other = rigRepo.createRig("demo-rig");
        store(other.id, "another-project");
        rigRepo.archiveRig(other.id);
        replaced.push(other.id);
      }
      const current = rigRepo.createRig("demo-rig");
      const yaml = `version: "0.2"
name: demo-rig
services:
  kind: compose
  compose_file: compose.yaml
${scenario === "explicit" ? "  project_name: requested-project\n" : ""}pods:
  - id: dev
    label: Development
    members:
      - id: impl
        agent_ref: local:agents/impl
        runtime: claude-code
        profile: default
        cwd: .
    edges: []
edges: []
`;
      const hook = await getBuildServicePrelaunchHook(orchestrator)(yaml, process.cwd(), [], []);
      const result = await must(hook)(current.id, replaced);
      expect(result.ok).toBe(scenario !== "failure" && scenario !== "ambiguous");
      if (scenario === "ambiguous") {
        expect(result.code).toBe("compose_project_conflict");
        for (const id of replaced) {
          expect(result.message).toContain(`${id}: ${must(rigRepo.getServicesRecord(id)).projectName}`);
        }
        expect(result.message).toContain("Set services.project_name in the rig spec YAML");
        expect(result.message).toContain("re-run the same command");
        expect(result.message).toContain("No services were started");
        expect(commands).toEqual([]);
        expect(rigRepo.getServicesRecord(current.id)).toBeNull();
      } else {
        const expected = scenario === "explicit" ? "requested-project" : "legacy-project";
        expect(must(rigRepo.getServicesRecord(current.id)).projectName).toBe(expected);
        expect(commands.some(cmd => cmd.includes(`-p '${expected}'`) && cmd.includes("up -d"))).toBe(true);
        expect(commands.some(cmd => cmd.includes("down"))).toBe(false);
        if (scenario === "success") {
          // Even explicit volume cleanup on the archived generation cannot destroy the live project.
          commands.length = 0;
          const teardown = await serviceOrchestrator.teardown(predecessor.id, { policyOverride: "down_and_volumes" });
          expect(teardown).toEqual({ ok: true, kept: `kept project legacy-project: still used by rig demo-rig (${current.id})` });
          expect(commands).toEqual([]);
          await serviceOrchestrator.teardown(current.id);
          expect(commands.some(cmd => cmd.includes("-p 'legacy-project'") && cmd.includes("down"))).toBe(true);
        }
      }
    } finally {
      db.close();
    }
  });

  // workspaces-43k2.4.4 (Jim, 2026-12-12, option A): two different-name rigs sharing an explicit project are equal owners and each
  // tears it down. An older generation unarchived beside its live successor is not: its teardown keeps the successor's project, and
  // the newest generation's teardown takes it down.
  it.each(["unrelated", "unarchived"])("a shared explicit project is torn down by each different-name owner, by the newest generation only (%s)", async (scenario) => {
    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const commands: string[] = [];
      const adapter = new ComposeServicesAdapter(cmd => { commands.push(cmd); return Promise.resolve(""); });
      const orchestrator = new ServiceOrchestrator({ clock: systemClock, monotonicClock: { nowMs: () => Date.now() }, rigRepo, composeAdapter: adapter });
      const first = rigRepo.createRig("first");
      if (scenario === "unarchived") rigRepo.archiveRig(first.id);
      const second = rigRepo.createRig(scenario === "unarchived" ? "first" : "second");
      if (scenario === "unarchived") rigRepo.unarchiveRig(first.id);
      for (const rig of [first, second]) {
        rigRepo.setServicesRecord(rig.id, {
          kind: "compose", specJson: JSON.stringify({ kind: "compose", composeFile: "compose.yaml", projectName: "shared" }),
          rigRoot: process.cwd(), composeFile: "compose.yaml", projectName: "shared", latestReceiptJson: "{}",
        });
      }
      if (scenario === "unarchived") {
        expect(await orchestrator.teardown(first.id)).toEqual({ ok: true, kept: `kept project shared: still used by rig first (${second.id})` });
        expect(must(rigRepo.getServicesRecord(first.id)).latestReceiptJson).toBe("{}");
        expect(commands).toEqual([]);
        expect(await orchestrator.teardown(second.id)).toEqual({ ok: true });
        expect(must(rigRepo.getServicesRecord(second.id)).latestReceiptJson).toBeNull();
        expect(commands).toHaveLength(1);
      } else {
        for (const rig of [first, second]) {
          expect(await orchestrator.teardown(rig.id)).toEqual({ ok: true });
          expect(must(rigRepo.getServicesRecord(rig.id)).latestReceiptJson).toBeNull();
        }
        expect(commands).toHaveLength(2);
      }
      expect(commands.every(cmd => cmd.includes("-p 'shared'") && cmd.includes("down"))).toBe(true);
    } finally { db.close(); }
  });

  it.each([undefined, "explicit-project"])("persists the actual project in both record and spec (%s)", async (explicit) => {
    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const boot = vi.fn(() => Promise.resolve({ ok: true as const, receipt: { kind: "compose" as const, composeFile: "compose.yaml", projectName: "", services: [], waitFor: [], capturedAt: parseInstant("2026-01-01T00:00:00.000Z") }, health: "healthy" as const }));
      const serviceOrchestrator = stubOf<ServiceOrchestrator>({ boot });
      // Other stages only participate in constructor DB-handle checks here.
      const orchestrator = new BootstrapOrchestrator(bootstrapOrchestratorDeps(
        { bundleInstallFacts: new SqliteBundleInstallFacts(db, inventoryOver(db)) },
        { specFile: nodeBootstrapSpecFile, runningNameFacts: new SqliteRunningNameFacts(db, db), daemonVersion: getDaemonVersion, workspaceRepository: createNodeWorkspaceRepository(), preflightExec: nodeRuntimeProbeExec(createNodePreflightExec("bootstrap.plan.preflight")),
          inventory: inventoryOver(db), rigRepo, serviceOrchestrator, bootstrapRepo: stubOf<ConstructorParameters<typeof BootstrapOrchestrator>[0]["bootstrapRepo"]>({}),
          runtimeVerifier: new RuntimeVerifier({ clock: systemClock, exec: () => Promise.resolve(""), verifications: new SqliteRuntimeVerifications(db) }), installExecutor: stubOf<ConstructorParameters<typeof BootstrapOrchestrator>[0]["installExecutor"]>({}), packageInstallService: stubOf<ConstructorParameters<typeof BootstrapOrchestrator>[0]["packageInstallService"]>({}),
        },
      ));
      const buildServicePrelaunchHook = getBuildServicePrelaunchHook(orchestrator);
      const yaml = `version: "0.2"
name: demo-rig
services:
  kind: compose
  compose_file: compose.yaml
${explicit ? `  project_name: ${explicit}\n` : ""}pods:
  - id: dev
    label: Development
    members:
      - id: impl
        agent_ref: local:agents/impl
        runtime: claude-code
        profile: default
        cwd: .
    edges: []
edges: []
`;
      const hook = await buildServicePrelaunchHook(yaml, process.cwd(), [], []);
      expect(hook).toBeDefined();
      const first = rigRepo.createRig("demo-rig");
      const second = rigRepo.createRig("demo-rig-2");
      for (const rig of [first, second]) {
        expect(await must(hook)(rig.id)).toMatchObject({ ok: true });
        const stored = must(rigRepo.getServicesRecord(rig.id));
        const expected = explicit ?? deriveComposeProjectName(rig.id);
        expect(stored.projectName).toBe(expected);
        expect((JSON.parse(stored.specJson) as { projectName?: string }).projectName).toBe(expected);
        expect(boot).toHaveBeenCalledWith(rig.id);
      }
      if (!explicit) {
        expect(must(rigRepo.getServicesRecord(first.id)).projectName)
          .not.toBe(must(rigRepo.getServicesRecord(second.id)).projectName);
      }
    } finally {
      db.close();
    }
  });
});
