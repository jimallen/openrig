import { nodeMonotonicClock } from "../../daemon/src/adapters/node-monotonic-clock.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { parse, stringify } from "yaml";
import { createDb } from "../../daemon/src/db/connection.js";
import { systemClock } from "../../daemon/src/adapters/system-clock.js";
import { ALL_MIGRATIONS } from "../../daemon/src/db/all-migrations.js";
import { migrate } from "../../daemon/src/db/migrate.js";
import { EventBus } from "../../daemon/src/domain/event-bus.js";
import { sqliteQueuePorts, composeQueueRepository } from "../../daemon/src/adapters/sqlite-queue-ports.js";
import { NO_CREDENTIAL_FILES } from "../../daemon/test/helpers/credential-files.js";
import { SqliteWatchdogJobs as WatchdogJobsRepository } from "../../daemon/src/adapters/sqlite-watchdog-jobs.js";
import { composeWorkflowRuntime } from "../../daemon/src/adapters/sqlite-workflow-composition.js";
import { buildExecutionView } from "../../daemon/src/domain/execution-view.js";
import { nodeExecutionViewFiles } from "../../daemon/src/adapters/node-execution-view-files.js";
import { SqliteExecutionViewSessions } from "../../daemon/src/adapters/sqlite-execution-view-sessions.js";
import { nodeLifecycleFiles } from "../../daemon/src/adapters/node-lifecycle-files.js";
import { createViewState, emptySnapshot } from "../src/state.js";
import { renderScreen } from "../src/render.js";
import { resolveEscapeAction } from "../src/input.js";
import { parseCommand } from "../src/grammar.js";
import { workflowDetail } from "../src/execution/workflow-model.js";
import type { ExecutionViewSnap } from "../src/execution/execution-model.js";
import type { FleetSnapshot } from "../src/types.js";
import { SqliteRigEventLog } from "../../daemon/src/adapters/sqlite-rig-event-log.js";
import { createNodeWorkspaceRepository } from "../../daemon/src/adapters/node-workspace-repository.js";
import { SqliteWorkflowSpecs } from "../../daemon/src/adapters/sqlite-workflow-specs.js";
import { WorkflowSpecCache } from "../../daemon/src/domain/workflow/workflow-spec-cache.js";
import { testHostRegistryPath, testSharedDocsRigsRoot } from "../../daemon/test/helpers/host-environment.js";
import { workflowStores } from "../../daemon/test/helpers/workflow-stores.js";
import { SqliteWorkflowInstances } from "../../daemon/src/adapters/sqlite-workflow-instances.js";
import { inventoryOver } from "../../daemon/test/helpers/seat-inventory.js";

const mission = "release-0.5.11";
const owner = "orch@example";
const expectedSteps = ["mission-outcome", "exact-release-candidate", "capability-delta", "exact-cut-substance", "release-verification", "git-canonicalization", "public-release", "parent-adoption", "record-shipped", "release-boundary"];
const evidenceDir = process.env["S05_EVIDENCE_DIR"];

function must<T>(value: T | null | undefined, label = "value"): T {
  if (value == null) throw new Error(`expected ${label} to be defined`);
  return value;
}

function firstLifecycle(exec: ExecutionViewSnap | null | undefined): Record<string, unknown> {
  return must(must(must(exec, "execution").lifecycle_instances, "lifecycle_instances")[0], "lifecycle_instances[0]");
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function recordArray(v: unknown): Record<string, unknown>[] {
  return Array.isArray(v) ? v.filter(isRecord) : [];
}

type ExecutionViewInput = Record<string, unknown> & Partial<Record<"view" | "mission" | "derived_at" | "sources" | "q1_lanes" | "q2_sequencing" | "q3_care" | "q4_ladder" | "q5_park" | "q6_parallelism" | "lifecycle_instances", unknown>>;
type FrontierPacket = Record<string, unknown> & Partial<Record<"queue_state" | "targeted_action", unknown>>;

function toExecutionViewSnap(raw: ExecutionViewInput): ExecutionViewSnap {
  if (raw.view !== "execution" || typeof raw.mission !== "string" || !isRecord(raw.sources)) {
    throw new Error("buildExecutionView did not return an execution view");
  }
  return {
    view: "execution",
    mission: raw.mission,
    derived_at: typeof raw.derived_at === "string" ? raw.derived_at : undefined,
    sources: raw.sources,
    q1_lanes: recordArray(raw.q1_lanes),
    q2_sequencing: recordArray(raw.q2_sequencing),
    q3_care: Array.isArray(raw.q3_care) ? recordArray(raw.q3_care) : undefined,
    q4_ladder: recordArray(raw.q4_ladder),
    q5_park: recordArray(raw.q5_park),
    q6_parallelism: isRecord(raw.q6_parallelism) ? raw.q6_parallelism : undefined,
    lifecycle_instances: Array.isArray(raw.lifecycle_instances) ? recordArray(raw.lifecycle_instances) : undefined,
  };
}

// Migrated real workflow/queue/wake producers; no daemon startup, provider, auth or tmux.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "s05-workflow-"));
  const missionPath = join(root, "missions", mission);
  mkdirSync(missionPath, { recursive: true });
  const project: unknown = parse(readFileSync(new URL("../../../docs/reference/project-release-profile.yaml", import.meta.url), "utf8"));
  const projectBytes = stringify(project);
  writeFileSync(join(root, "project.yaml"), projectBytes);
  writeFileSync(join(missionPath, "mission.yaml"), stringify({ kind: "mission", metadata: { name: mission }, composition: { slices: [] } }));
  const db = createDb(); migrate(db, ALL_MIGRATIONS);
  const bus = new EventBus(new SqliteRigEventLog(db));
  const queue = composeQueueRepository(db, bus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true });
  const jobs = new WatchdogJobsRepository(db, systemClock); queue.attachWatchdogJobsRepository(jobs);
  const stop = queue.startWaitReminders();
  const runtime = composeWorkflowRuntime({ clock: systemClock, ...workflowStores(db), hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, db, inventory: inventoryOver(db), workflowSpecs: new SqliteWorkflowSpecs(db), eventBus: bus, queueRepo: queue, watchdogJobsRepo: jobs });
  const projection = async () => toExecutionViewSnap(await buildExecutionView({ clock: systemClock, repository: createNodeWorkspaceRepository(), files: nodeExecutionViewFiles, sessions: new SqliteExecutionViewSessions(db), watchdogJobs: jobs, queueItems: sqliteQueuePorts(db).items, queueWakes: sqliteQueuePorts(db).wakes, queueTransitions: sqliteQueuePorts(db).transitions, workflowInstances: new SqliteWorkflowInstances(db), specCache: new WorkflowSpecCache(new SqliteWorkflowSpecs(db), nodeLifecycleFiles, systemClock), slicesRoot: () => join(root, "missions"), rigsRoot: testSharedDocsRigsRoot }, { mission }));
  const snapshot = async (): Promise<FleetSnapshot> => ({ ...emptySnapshot(), execution: await projection(), executionMission: mission, hydratedAt: new Date().toISOString(), hosts: [{ name: "fixture", reachable: true, rigs: [{ name: "example", pods: [{ name: "orch", agents: [{ name: "orch.lead", session: owner, spec: "analyst", runtime: "codex", model: "gpt-6", context: null, tokens: null, status: "active", live: true }] }] }] }] });
  return { root, missionPath, project, projectBytes, db, queue, jobs, runtime, projection, snapshot, close: () => { stop(); db.close(); rmSync(root, { recursive: true, force: true }); } };
}

describe("connected workflow journey", () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => { f = fixture(); });
  afterEach(() => { f.close(); });
  it("follows real active → wait → blocker completion → resumed progress → complete with no successor", async () => {
    const run = await f.runtime.instantiateLifecycle({ missionPath: f.missionPath, operationKey: "s05-proof", rootObjective: "Deliver this release", createdBySession: owner });
    let snap = await f.snapshot();
    const view = createViewState({ instanceId: "s05", getSnapshot: () => snap });
    const save = async (name: string) => {
      snap = await f.snapshot();
      if (evidenceDir) {
        mkdirSync(evidenceDir, { recursive: true });
        writeFileSync(join(evidenceDir, `${name}.json`), JSON.stringify(snap, null, 2));
        writeFileSync(join(evidenceDir, `${name}.txt`), renderScreen(view.get(), snap, { cols: 120, rows: 36 }).lines.join("\n"));
      }
    };
    view.dispatch(parseCommand(`mission ${mission}`));
    await save("active");
    expect(firstLifecycle(snap.execution)["graph_source"]).toMatchObject({ mode: "project-profile" });
    const overview = renderScreen(view.get(), snap, { cols: 120, rows: 36 });
    expect(overview.lines.join("\n")).toContain("WORKFLOWS");
    view.dispatch(parseCommand(`workflow ${run.instance.instanceId}`));
    let detail = must(workflowDetail(must(snap.execution, "snap.execution"), `workflow:${run.instance.instanceId}`, 90), "workflowDetail").map((l) => l.text).join("\n");
    expect(detail).toContain("receipt missing");
    expect(detail.replace(/\s+/g, " ")).toContain("does not establish acceptance");
    expect(detail).toContain("Post-release housekeeping");
    expect(detail).toContain("No successor activation step is bound");
    expect(detail).toContain("project-profile");
    view.dispatch(parseCommand(`packet ${run.entryQitemId}`));
    const packetView = view.get();
    view.dispatch({ type: "layout", contentMaxOffset: 100, contentTargetCount: 3 });
    view.dispatch({ type: "content-scroll", delta: 7 });
    view.dispatch({ type: "drill", resource: "agent", name: owner });
    expect(view.get().lastError).toBeNull();
    expect(view.get().drill.at(-1)?.name).toBe("orch.lead");
    view.dispatch(must(resolveEscapeAction({ type: "key", key: "escape" }, view.get()), "escape action"));
    expect(view.get().executionOpen).toBe(packetView.executionOpen);
    expect(view.get().contentOffset).toBe(7);
    const blocker = await f.queue.create({ sourceSession: owner, destinationSession: "review@example", body: "Inspect candidate evidence", summary: "Candidate evidence from review", nudge: false });
    await f.runtime.project({ instanceId: run.instance.instanceId, currentPacketId: run.entryQitemId, actorSession: owner, exit: "waiting", resultNote: "Waiting for candidate evidence from review", blockedOn: blocker.qitemId });
    view.dispatch({ type: "content-scroll", delta: -100 }); await save("waiting");
    const frontier = recordArray(firstLifecycle(snap.execution)["frontier_packets"]);
    expect(frontier[0]).toMatchObject({ queue_state: "blocked", blocked_on: blocker.qitemId, wake: { kind: "timer", phase: "armed", live: true }, wake_schedule: { interval_seconds: 300 }, latest_transition: { actor_session: owner } });
    detail = must(workflowDetail(must(snap.execution, "snap.execution"), `packet:${run.entryQitemId}`, 60), "packet detail").map((l) => l.text).join("\n");
    expect(detail).toContain("Candidate evidence from review");
    expect(detail).toContain("300 seconds");
    f.queue.update({ qitemId: blocker.qitemId, actorSession: "review@example", state: "done", closureReason: "no-follow-on" });
    await save("resumed");
    const resumed: FrontierPacket = must(recordArray(firstLifecycle(snap.execution)["frontier_packets"])[0], "resumed frontier[0]");
    expect(resumed.queue_state).toBe("pending");
    // Current YAML changing does not silently replace the compiled graph being shown.
    writeFileSync(join(f.root, "project.yaml"), f.projectBytes + "\n# later edit\n");
    expect(firstLifecycle(await f.projection())["compiled_input_digest"]).toBe(firstLifecycle(snap.execution)["compiled_input_digest"]);
    for (const step of expectedSteps) {
      const current = must(f.runtime.inspect(run.instance.instanceId).frontier[0], `frontier[0] at ${step}`);
      expect(current.stepId).toBe(step);
      await f.runtime.project({ instanceId: run.instance.instanceId, currentPacketId: current.packetId, actorSession: owner, exit: step === "release-boundary" ? "done" : "handoff", closureEvidence: { evidence_ref: `proof/${step}.md` } });
    }
    view.dispatch(parseCommand(`workflow ${run.instance.instanceId}`)); await save("completed");
    expect(firstLifecycle(snap.execution)["status"]).toBe("completed");
    detail = must(workflowDetail(must(snap.execution, "snap.execution"), `workflow:${run.instance.instanceId}`, 72), "completed workflow detail").map((l) => l.text).join("\n");
    expect(detail).toContain("No current work packet · workflow completed");
    expect(detail).not.toContain("receipt missing");
    expect(detail).toContain("proof/release-boundary.md");
    expect(existsSync(join(f.missionPath, "proof", "release-boundary.md"))).toBe(false);
    expect(detail.replace(/\s+/g, " ")).toContain("Receipt recorded means an attributed evidence reference was recorded; it does not establish acceptance.");
    expect(detail).toContain("orch@example");
    for (const cols of [60, 84, 120]) {
      const screen = renderScreen(view.get(), snap, { cols, rows: 24 });
      expect(screen.lines.every((line) => line.length <= cols)).toBe(true);
      expect(screen.contentMaxOffset).toBeGreaterThan(0);
    }
    if (evidenceDir) writeFileSync(join(evidenceDir, "project.yaml"), f.projectBytes);
  });

  it("keeps optional successor and a missing packet binding honest", async () => {
    writeFileSync(join(f.missionPath, "mission.yaml"), stringify({ kind: "mission", metadata: { name: mission }, composition: { slices: [] }, lifecycle: { profile: "release-boundary-v0", mode: "extend", workflow: { steps: [{ id: "activate-successor", actor_role: "orchestrator", depends_on: ["release-boundary"], allowed_exits: ["done", "waiting", "failed"] }] } } }));
    const run = await f.runtime.instantiateLifecycle({ missionPath: f.missionPath, operationKey: "next", rootObjective: "Release", createdBySession: owner });
    f.db.prepare("DELETE FROM workflow_frontier_bindings WHERE packet_id = ?").run(run.entryQitemId);
    const execution = await f.projection();
    const body = must(workflowDetail(execution, `workflow:${run.instance.instanceId}`, 100), "workflowDetail").map((l) => l.text).join("\n");
    expect(body).toContain("Optional successor");
    expect(body).toContain("0 step bindings");
    const missing: FrontierPacket = must(recordArray(firstLifecycle(execution)["frontier_packets"])[0], "missing frontier[0]");
    expect(missing.targeted_action).toBe("INDETERMINATE");
    expect(workflowDetail(execution, "packet:missing-after-refresh", 100)).toBeNull();
  });
});
