import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-pocg.35: RED->GREEN tests for workflow bounded-context architecture debt:
// - F605 (DDD-006): workflow rig binding resolves through canonical resolveRigReference (id first, archived refused, ambiguity refused)
// - F607 (DDD-003): startup noise-dir spec prune protects specs pinned by non-terminal instances (active/waiting/failed) and unreadable pin state
// - F617 (HEX-003): WorkflowRuntime populates explicit target states/closure reasons on abort, resume, route, gate-park instantiation, and stuck-exception commits
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { testHostRegistryPath } from "./helpers/host-environment.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { workflowStores } from "./helpers/workflow-stores.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteWorkflowRigDirectory } from "../src/adapters/sqlite-workflow-rig-directory.js";
import { SqliteWorkflowRuntimeCommitter } from "../src/adapters/sqlite-workflow-runtime-committer.js";
import { SqliteWorkflowSpecs } from "../src/adapters/sqlite-workflow-specs.js";
import { composeWorkflowRuntime } from "../src/adapters/sqlite-workflow-composition.js";
import type { WorkflowRuntime } from "../src/domain/workflow/workflow-runtime.js";
import type {
  StuckExceptionClosuresCommit,
  WorkflowAbortCommit,
  WorkflowInstantiationCommit,
  WorkflowResumeCommit,
  WorkflowRouteCommit,
  WorkflowRuntimeCommitter,
} from "../src/domain/workflow/workflow-runtime-committer.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { instantOf } from "../src/domain/time-values.js";
import { requireWorkflowInstanceVersion } from "../src/domain/workflow/workflow-instance-store.js";

const ROLE_ONLY_SPEC = `workflow:
  id: pocg35-role-wf
  version: 1
  objective: F605 rig binding proof
  target:
    rig: r
  entry:
    role: planner
  roles:
    planner: {}
    driver: {}
  steps:
    - id: plan
      actor_role: planner
      allowed_exits:
        - handoff
      next_hop: drive
    - id: drive
      actor_role: driver
      allowed_exits:
        - done
`;

const WORKTREE_SPEC = `workflow:
  id: pocg35-worktree-wf
  version: 1
  objective: F607 pinned worktree spec proof
  entry:
    role: worker
  exception_routing:
    default: orchestrator
    orchestrator_role: orchestrator
  roles:
    orchestrator:
      preferred_targets:
        - orch@rig
    worker:
      preferred_targets:
        - dev-worker@rig
  steps:
    - id: s1
      actor_role: worker
      allowed_exits:
        - handoff
        - failed
      next_hop: s2
    - id: s2
      actor_role: worker
      allowed_exits:
        - done
`;

const HUMAN_GATE_SPEC = `workflow:
  id: pocg35-gate-wf
  version: 1
  objective: F617 gate-park and route proof
  entry:
    role: worker
  roles:
    worker:
      preferred_targets:
        - dev-worker@rig
  steps:
    - id: approve
      actor_role: worker
      gate:
        target: human@kernel
        summary: "Please approve"
        evidence_ref: "test://pocg35-gate"
      allowed_exits:
        - done
`;

const DAG_SPEC = `workflow:
  id: pocg35-dag-wf
  version: 1
  objective: F617 DAG resume proof
  entry:
    role: worker
  exception_routing:
    default: orchestrator
    orchestrator_role: orchestrator
  roles:
    orchestrator:
      preferred_targets:
        - orch@rig
    worker:
      preferred_targets:
        - dev-worker@rig
  steps:
    - id: s1
      actor_role: worker
      depends_on: []
      allowed_exits:
        - done
        - failed
`;

function seedSeat(
  db: Database.Database,
  rigId: string,
  rigName: string,
  pod: string,
  member: string,
  opts: { role?: string; runtime?: string; sessionStatus?: string; cwd?: string } = {},
): string {
  const nodeId = `n-${rigId}-${pod}-${member}`;
  const sessionId = `s-${rigId}-${pod}-${member}`;
  const sessionName = `${pod}-${member}@${rigName}`;
  db.prepare(
    `INSERT INTO nodes (id, rig_id, logical_id, role, runtime, cwd) VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(nodeId, rigId, `${pod}.${member}`, opts.role ?? null, opts.runtime ?? "claude-code", opts.cwd ?? null);
  db.prepare(
    `INSERT INTO sessions (id, node_id, session_name, status) VALUES (?, ?, ?, ?)`,
  ).run(sessionId, nodeId, sessionName, opts.sessionStatus ?? "running");
  return sessionName;
}

describe("workspaces-pocg.35: workflow bounded-context architecture debt", () => {
  let db: Database.Database;
  let bus: EventBus;
  let queueRepo: ComposedQueueRepository;
  let runtime: WorkflowRuntime;
  let tmp: string;

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    bus = new EventBus(new SqliteRigEventLog(db));
    queueRepo = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: () => true,
      transport: { send: () => Promise.resolve({ ok: true, verified: true }) },
    });
    queueRepo.attachOutbox(new OutboxHandler(db), testOutboxPorts(db).seatDirectory);
    tmp = mkdtempSync(join(tmpdir(), "pocg35-"));
    runtime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()),
      ...workflowStores(db),
      hostRegistryPath: testHostRegistryPath,
      credentialFiles: NO_CREDENTIAL_FILES,
      db,
      inventory: inventoryOver(db),
      workflowSpecs: new SqliteWorkflowSpecs(db),
      eventBus: bus,
      queueRepo,
    });
  });

  afterEach(() => {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  });

  describe("F605 (DDD-006): workflow rig binding uses canonical resolveRigReference", () => {
    it("archived gen-1 and live gen-2 rig 'r': role resolution returns the gen-2 seat, workspace root confines to gen-2, and archived-only role is ignored", async () => {
      const gen1Id = "01GEN1ARCHIVED000000000001";
      const gen2Id = "01GEN2LIVE0000000000000002";
      db.prepare(
        `INSERT INTO rigs (id, name, created_at, archived_at, workspace_json) VALUES (?, 'r', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', ?)`,
      ).run(gen1Id, JSON.stringify({ workspaceRoot: "/tmp/gen1-stale" }));
      db.prepare(
        `INSERT INTO rigs (id, name, created_at, archived_at, workspace_json) VALUES (?, 'r', '2026-03-01T00:00:00.000Z', NULL, ?)`,
      ).run(gen2Id, JSON.stringify({ workspaceRoot: "/tmp/gen2-live" }));

      // Archived gen-1 has stale seats + a role that gen-2 no longer declares.
      seedSeat(db, gen1Id, "r", "dev", "planner-old", { role: "planner", sessionStatus: "stopped" });
      seedSeat(db, gen1Id, "r", "dev", "driver-old", { role: "driver", sessionStatus: "running" });
      seedSeat(db, gen1Id, "r", "dev", "legacy-only", { role: "retired_role", sessionStatus: "stopped" });

      // Live gen-2 has live seats for planner and driver.
      const gen2Planner = seedSeat(db, gen2Id, "r", "dev", "planner-new", { role: "planner", sessionStatus: "running" });
      const gen2Driver = seedSeat(db, gen2Id, "r", "dev", "driver-new", { role: "driver", sessionStatus: "running" });

      const dir = new SqliteWorkflowRigDirectory(db);
      expect(dir.boundRigId("r")).toBe(mintRigId(gen2Id));
      expect(dir.rigWorkspaceRoot("r")).toBe("/tmp/gen2-live");
      expect(dir.rigDeclaresRole("r", "retired_role")).toBe(false);
      expect(dir.rigDeclaresRole("r", "driver")).toBe(true);

      const specPath = join(tmp, "role-only.yaml");
      writeFileSync(specPath, ROLE_ONLY_SPEC);
      const inst = await runtime.instantiate({
        specPath,
        rootObjective: "F605 gen-2 resolution",
        createdBySession: "orch@r",
      });
      expect(inst.entryOwnerSession).toBe(gen2Planner);

      const proj = await runtime.projector.project({
        instanceId: inst.instance.instanceId,
        currentPacketId: inst.entryQitemId,
        exit: "handoff",
        actorSession: gen2Planner,
      });
      expect(proj.nextOwnerSession).toBe(gen2Driver);
    });

    it("refuses archived-only rigs and ambiguous live names, while resolving exact RigId first", async () => {
      const archivedId = "01ARCHONLY0000000000000001";
      db.prepare(
        `INSERT INTO rigs (id, name, created_at, archived_at) VALUES (?, 'gone', '2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z')`,
      ).run(archivedId);

      const dup1 = "01DUPRIG000000000000000001";
      const dup2 = "01DUPRIG000000000000000002";
      db.prepare(`INSERT INTO rigs (id, name, created_at) VALUES (?, 'dup', '2026-01-01T00:00:00.000Z')`).run(dup1);
      db.prepare(`INSERT INTO rigs (id, name, created_at) VALUES (?, 'dup', '2026-02-01T00:00:00.000Z')`).run(dup2);
      const dup2Planner = seedSeat(db, dup2, "dup", "dev", "planner2", { role: "planner", sessionStatus: "running" });
      const dup2Driver = seedSeat(db, dup2, "dup", "dev", "driver2", { role: "driver", sessionStatus: "running" });

      const dir = new SqliteWorkflowRigDirectory(db);
      expect(dir.isRigRegistered("gone")).toBe(false);
      expect(dir.isRigRegistered(archivedId)).toBe(false);
      expect(dir.boundRigId("gone")).toBeNull();
      expect(dir.boundRigId(archivedId)).toBeNull();
      expect(dir.registeredRigNames()).not.toContain("gone");

      // Ambiguous name refused (never picks oldest).
      expect(dir.isRigRegistered("dup")).toBe(false);
      expect(dir.boundRigId("dup")).toBeNull();

      // Exact RigId resolves unambiguously even when two live rigs share the name.
      db.prepare(`UPDATE rigs SET workspace_json = ? WHERE id = ?`).run(
        JSON.stringify({ workspaceRoot: "/tmp/dup2-root" }),
        dup2,
      );
      expect(dir.isRigRegistered(dup2)).toBe(true);
      expect(dir.boundRigId(dup2)).toBe(mintRigId(dup2));
      expect(dir.rigDeclaresRole(dup2, "driver")).toBe(true);
      expect(dir.rigWorkspaceRoot("gone")).toBeNull();
      expect(dir.rigWorkspaceRoot("dup")).toBeNull();
      expect(dir.rigWorkspaceRoot(dup2)).toBe("/tmp/dup2-root");

      const specPath = join(tmp, "dup-role.yaml");
      writeFileSync(specPath, ROLE_ONLY_SPEC);
      await expect(
        runtime.instantiate({ specPath, rootObjective: "ambiguous", createdBySession: "orch@dup", targetRig: "dup" }),
      ).rejects.toMatchObject({ code: "bound_rig_unknown" });

      const boundById = await runtime.instantiate({
        specPath,
        rootObjective: "explicit id",
        createdBySession: "orch@dup",
        targetRig: dup2,
      });
      expect(boundById.entryOwnerSession).toBe(dup2Planner);
      const proj = await runtime.projector.project({
        instanceId: boundById.instance.instanceId,
        currentPacketId: boundById.entryQitemId,
        exit: "handoff",
        actorSession: dup2Planner,
      });
      expect(proj.nextOwnerSession).toBe(dup2Driver);
    });
  });

  describe("F607 (DDD-003): startup prune protects specs pinned by non-terminal instances", () => {
    it("instance active on a spec under /.worktrees/: prune keeps it and projection still finds the spec", async () => {
      db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
      seedSeat(db, "r-1", "rig", "dev", "worker", { role: "worker", sessionStatus: "running" });

      const worktreeDir = join(tmp, ".worktrees", "feature-1", "workflows");
      mkdirSync(worktreeDir, { recursive: true });
      const specPath = join(worktreeDir, "active.yaml");
      writeFileSync(specPath, WORKTREE_SPEC);

      const inst = await runtime.instantiate({
        specPath,
        rootObjective: "active on worktree spec",
        createdBySession: "orch@rig",
      });

      // Simulate daemon restart startup prune.
      const removed = runtime.specCache.pruneNoiseDirRows();
      expect(removed).toBe(0);
      expect(runtime.specCache.getByNameVersion("pocg35-worktree-wf", "1")).not.toBeNull();

      // Projection still finds the cached spec (never throws spec_not_cached).
      const proj = await runtime.projector.project({
        instanceId: inst.instance.instanceId,
        currentPacketId: inst.entryQitemId,
        exit: "handoff",
        actorSession: "dev-worker@rig",
      });
      expect(proj.nextStepId).toBe("s2");
    });

    it("protects waiting/failed/unreadable worktree specs while pruning completed/aborted/unpinned ones (cache & store)", () => {
      const store = new SqliteWorkflowSpecs(db);
      const makeWorktreeSpec = (name: string) => {
        const dir = join(tmp, ".worktrees", name, "workflows");
        mkdirSync(dir, { recursive: true });
        const p = join(dir, `${name}.yaml`);
        writeFileSync(p, WORKTREE_SPEC.replace("pocg35-worktree-wf", name));
        runtime.specCache.readThrough(p);
      };
      const seedInstance = (id: string, name: string, status: string) => {
        db.prepare(
          `INSERT INTO workflow_instances (instance_id, workflow_name, workflow_version, created_by_session, created_at, status, current_frontier_json, hop_count)
           VALUES (?, ?, '1', 'orch@rig', '2026-12-15T00:00:00.000Z', ?, '[]', 0)`,
        ).run(id, name, status);
      };

      makeWorktreeSpec("wf-waiting");
      seedInstance("i-wait", "wf-waiting", "waiting");

      makeWorktreeSpec("wf-failed");
      seedInstance("i-fail", "wf-failed", "failed");

      makeWorktreeSpec("wf-completed");
      seedInstance("i-done", "wf-completed", "completed");

      makeWorktreeSpec("wf-aborted");
      seedInstance("i-abort", "wf-aborted", "aborted");

      makeWorktreeSpec("wf-unpinned");

      makeWorktreeSpec("wf-unknown-status");
      seedInstance("i-unk", "wf-unknown-status", "future_unknown_status");

      // Unreadable status BLOB in workflow_instances -> pin "unknown" -> must NOT be pruned.
      makeWorktreeSpec("wf-unreadable-status");
      db.prepare(
        `INSERT INTO workflow_instances (instance_id, workflow_name, workflow_version, created_by_session, created_at, status, current_frontier_json, hop_count)
         VALUES ('i-blob', 'wf-unreadable-status', '1', 'orch@rig', '2026-12-15T00:00:00.000Z', X'00', '[]', 0)`,
      ).run();

      // Blanked versionless row with damaged spec_json -> identity "unreadable" -> must NOT be pruned.
      db.prepare(
        `INSERT INTO workflow_specs (spec_id, name, version, purpose, target_rig, roles_json, steps_json, coordination_terminal_turn_rule, source_path, source_hash, cached_at, status, error_message, spec_json)
         VALUES ('spec-bad-json', 'broken.yaml', '', NULL, NULL, '{}', '[]', 'hot_potato', '/tmp/.worktrees/bad/workflows/broken.yaml', 'h', '2026-12-15T00:00:00.000Z', 'error', 'err', '{not-json')`,
      ).run();

      // Pure diagnostic-only row (no version, no spec_json) under /.worktrees/ -> identity null -> safe to prune.
      db.prepare(
        `INSERT INTO workflow_specs (spec_id, name, version, purpose, target_rig, roles_json, steps_json, coordination_terminal_turn_rule, source_path, source_hash, cached_at, status, error_message, spec_json)
         VALUES ('spec-pure-diag', 'diag.yaml', '', NULL, NULL, '{}', '[]', 'hot_potato', '/tmp/.worktrees/diag/workflows/diag.yaml', 'h', '2026-12-15T00:00:00.000Z', 'error', 'err', NULL)`,
      ).run();

      // Both cache prune and direct store prune honor the domain pin rule.
      const removed = runtime.specCache.pruneNoiseDirRows();
      expect(removed).toBe(4);
      expect(store.findByNameVersion("wf-waiting", "1")).toBeDefined();
      expect(store.findByNameVersion("wf-failed", "1")).toBeDefined();
      expect(store.findByNameVersion("wf-unknown-status", "1")).toBeDefined();
      expect(store.findByNameVersion("wf-unreadable-status", "1")).toBeDefined();
      expect(store.findById("spec-bad-json")).toBeDefined();
      expect(store.findById("spec-pure-diag")).toBeUndefined();
      expect(store.findByNameVersion("wf-completed", "1")).toBeUndefined();
      expect(store.findByNameVersion("wf-aborted", "1")).toBeUndefined();
      expect(store.findByNameVersion("wf-unpinned", "1")).toBeUndefined();

      // Direct store call also refuses to prune pinned/unreadable rows.
      expect(store.pruneNoiseDirRows()).toBe(0);
      expect(store.findByNameVersion("wf-waiting", "1")).toBeDefined();
      expect(store.findByNameVersion("wf-failed", "1")).toBeDefined();
      expect(store.findById("spec-bad-json")).toBeDefined();
    });
  });

  describe("F617 (HEX-003): WorkflowRuntime supplies explicit target states/closure reasons to WorkflowRuntimeCommitter", () => {
    it("recording committer receives explicit domain-chosen states on abort, linear resume, DAG resume, route (with repark), gate-park instantiation, and stuck-exception closures", async () => {
      db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
      seedSeat(db, "r-1", "rig", "dev", "worker", { role: "worker", sessionStatus: "running" });
      seedSeat(db, "r-1", "rig", "dev", "worker2", { role: "worker", sessionStatus: "running" });

      const recorded: {
        instantiations: WorkflowInstantiationCommit[];
        aborts: WorkflowAbortCommit[];
        resumes: WorkflowResumeCommit[];
        routes: WorkflowRouteCommit[];
        stuckClosures: StuckExceptionClosuresCommit[];
      } = {
        instantiations: [],
        aborts: [],
        resumes: [],
        routes: [],
        stuckClosures: [],
      };

      const recordingRuntime = composeWorkflowRuntime({ clock: clockFrom(() => new Date()),
        ...workflowStores(db),
        hostRegistryPath: testHostRegistryPath,
        credentialFiles: NO_CREDENTIAL_FILES,
        db,
        inventory: inventoryOver(db),
        workflowSpecs: new SqliteWorkflowSpecs(db),
        eventBus: bus,
        queueRepo,
        buildRuntimeCommitter: (parts): WorkflowRuntimeCommitter => {
          const inner = new SqliteWorkflowRuntimeCommitter(
            db,
            parts.queueRepo,
            parts.instanceStore,
            parts.trailLog,
            parts.watchdogJobsRepo,
          );
          return {
            commitInstantiation: (commit) => {
              recorded.instantiations.push(commit);
              return inner.commitInstantiation(commit);
            },
            commitStuckExceptionClosures: (prepare) =>
              inner.commitStuckExceptionClosures(() => {
                const commit = prepare();
                recorded.stuckClosures.push(commit);
                return commit;
              }),
            commitAbort: (prepare) =>
              inner.commitAbort(() => {
                const commit = prepare();
                recorded.aborts.push(commit);
                return commit;
              }),
            commitResume: (prepare) =>
              inner.commitResume(() => {
                const commit = prepare();
                recorded.resumes.push(commit);
                return commit;
              }),
            commitRoute: (prepare) =>
              inner.commitRoute(() => {
                const commit = prepare();
                recorded.routes.push(commit);
                return commit;
              }),
          };
        },
      });

      const workSpecPath = join(tmp, "wf.yaml");
      writeFileSync(workSpecPath, WORKTREE_SPEC);
      const gateSpecPath = join(tmp, "gate.yaml");
      writeFileSync(gateSpecPath, HUMAN_GATE_SPEC);
      const dagSpecPath = join(tmp, "dag.yaml");
      writeFileSync(dagSpecPath, DAG_SPEC);

      // 1. Abort commit carries explicit packetState, closureReason, instanceStatus.
      const toAbort = await recordingRuntime.instantiate({
        specPath: workSpecPath,
        rootObjective: "abort test",
        createdBySession: "orch@rig",
      });
      await recordingRuntime.abort({
        instanceId: toAbort.instance.instanceId,
        reason: "operator canceled",
        actorSession: "orch@rig",
      });
      expect(recorded.aborts).toHaveLength(1);
      expect(recorded.aborts[0]).toMatchObject({
        packetState: "canceled",
        closureReason: "failed",
        instanceStatus: "aborted",
        currentStepId: "clear",
      });

      // 2. Gate-park instantiation + route (with repark) carry explicit packetState & closureReason.
      const gated = await recordingRuntime.instantiate({
        specPath: gateSpecPath,
        rootObjective: "gate test",
        createdBySession: "orch@rig",
      });
      const gateInstCommit = recorded.instantiations.find((c) => c.createInstance.instanceId === gated.instance.instanceId);
      expect(gateInstCommit?.gatePark).toMatchObject({
        packetState: "blocked",
        closureReason: "blocked_on",
      });
      await recordingRuntime.route({
        instanceId: gated.instance.instanceId,
        toSession: "dev-worker2@rig",
        actorSession: "orch@rig",
        reason: "handoff gate to worker2",
      });
      expect(recorded.routes).toHaveLength(1);
      expect(recorded.routes[0]?.closeOldPacket).toMatchObject({
        packetState: "handed-off",
        closureReason: "handed_off_to",
      });
      expect(recorded.routes[0]?.repark).toMatchObject({
        packetState: "blocked",
        closureReason: "blocked_on",
      });
      expect(recorded.routes[0]?.instanceStatus).toBe("waiting");

      // 3. Linear resume carries explicit instanceStatus and exception closure states.
      const linearFail = await recordingRuntime.instantiate({
        specPath: workSpecPath,
        rootObjective: "linear resume test",
        createdBySession: "orch@rig",
      });
      await recordingRuntime.project({
        instanceId: linearFail.instance.instanceId,
        currentPacketId: linearFail.entryQitemId,
        exit: "failed",
        resultNote: "linear boom",
        actorSession: "dev-worker@rig",
      });
      await recordingRuntime.resume({
        instanceId: linearFail.instance.instanceId,
        actorSession: "orch@rig",
        decision: "retry linear",
      });
      expect(recorded.resumes).toHaveLength(1);
      expect(recorded.resumes[0]?.instanceStatus).toBe("active");
      expect(recorded.resumes[0]?.closeExceptionPackets.length).toBeGreaterThan(0);
      expect(recorded.resumes[0]?.closeExceptionPackets[0]).toMatchObject({
        packetState: "done",
        closureReason: "no-follow-on",
      });

      // 4. DAG resume carries explicit instanceStatus and exception closure states.
      const dagFail = await recordingRuntime.instantiate({
        specPath: dagSpecPath,
        rootObjective: "dag resume test",
        createdBySession: "orch@rig",
      });
      await recordingRuntime.project({
        instanceId: dagFail.instance.instanceId,
        currentPacketId: dagFail.entryQitemId,
        exit: "failed",
        resultNote: "dag boom",
        actorSession: "dev-worker@rig",
      });
      await recordingRuntime.resume({
        instanceId: dagFail.instance.instanceId,
        occurrenceId: dagFail.entryQitemId,
        actorSession: "orch@rig",
        decision: "retry dag",
      });
      expect(recorded.resumes).toHaveLength(2);
      expect(recorded.resumes[1]?.instanceStatus).toBe("active");
      expect(recorded.resumes[1]?.closeExceptionPackets.length).toBeGreaterThan(0);
      expect(recorded.resumes[1]?.closeExceptionPackets[0]).toMatchObject({
        packetState: "done",
        closureReason: "no-follow-on",
      });

      // 5. Stuck-exception reconciliation carries explicit packetState & closureReason.
      const stuckOwner = await recordingRuntime.instantiate({
        specPath: workSpecPath,
        rootObjective: "stuck closure test",
        createdBySession: "orch@rig",
      });
      // Seed an open stuck_overdue exception item for a packet that is no longer overdue (instance aborted).
      await recordingRuntime.abort({
        instanceId: stuckOwner.instance.instanceId,
        reason: "done for stuck test",
        actorSession: "orch@rig",
      });
      await queueRepo.create({
        sourceSession: "orch@rig",
        destinationSession: "orch@rig",
        body: "synthetic overdue exception",
        priority: "urgent",
        tier: "mode2",
        tags: [
          "workflow-exception",
          "exception:stuck_overdue",
          `workflow:${stuckOwner.instance.workflowName}`,
          `instance:${stuckOwner.instance.instanceId}`,
          `occurrence:${stuckOwner.entryQitemId}`,
        ],
      });
      const closedStuck = recordingRuntime.reconcileStuckExceptions(stuckOwner.instance.instanceId);
      expect(closedStuck).toBe(1);
      const nonEmptyStuck = recorded.stuckClosures.find((c) => c.closures.length > 0);
      expect(nonEmptyStuck?.closures[0]).toMatchObject({
        packetState: "done",
        closureReason: "no-follow-on",
      });
    });

    it("SqliteWorkflowRuntimeCommitter persists domain-supplied target states verbatim rather than hardcoding literals", async () => {
      db.prepare(`INSERT INTO rigs (id, name) VALUES ('r-1', 'rig')`).run();
      seedSeat(db, "r-1", "rig", "dev", "worker", { role: "worker", sessionStatus: "running" });

      const workSpecPath = join(tmp, "obedience.yaml");
      writeFileSync(workSpecPath, WORKTREE_SPEC);
      const run = await runtime.instantiate({
        specPath: workSpecPath,
        rootObjective: "adapter obedience",
        createdBySession: "orch@rig",
      });

      const committer = new SqliteWorkflowRuntimeCommitter(
        db,
        queueRepo,
        runtime.instanceStore,
        runtime.trailLog,
      );

      // Drive commitAbort with distinct non-default valid target states ("failed" instance, "in-progress" packet, "done" trail)
      // to prove the adapter writes the domain-chosen values verbatim instead of ignoring them for hardcoded literals.
      committer.commitAbort(() => ({
        instanceId: run.instance.instanceId,
        actorSession: "orch@rig",
        identityProvenance: null,
        reason: "custom domain mapping",
        closedAt: instantOf(new Date("2026-12-15T12:00:00.000Z")),
        expectedVersion: requireWorkflowInstanceVersion(run.instance),
        packetState: "in-progress",
        closureReason: "done",
        instanceStatus: "failed",
        currentStepId: "s1",
        transitionNote: "custom-note-from-domain",
        packets: [{ packetId: run.entryQitemId, stepId: "s1", stepRole: "worker" }],
        event: {
          type: "workflow.failed",
          instanceId: run.instance.instanceId,
          workflowName: run.instance.workflowName,
          reason: "custom domain mapping",
        },
      }));

      expect(queueRepo.getById(run.entryQitemId)?.state).toBe("in-progress");
      expect(runtime.instanceStore.getByIdOrThrow(run.instance.instanceId).status).toBe("failed");
      expect(runtime.instanceStore.getByIdOrThrow(run.instance.instanceId).currentStepId).toBe("s1");
      const trail = runtime.trailLog.listForInstance(run.instance.instanceId);
      expect(trail[0]?.closureReason).toBe("done");
    });
  });
});
