import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { composeRigLifecycleService } from "../src/adapters/sqlite-lifecycle-b-composition.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
// workspaces-2kk9 U1: `rig remove` and `rig shrink` (removeNode, shrinkPod) carry the seat's worktree warnings: the trees it leaves behind, listed
// by seatWorktreeWarnings (seat-worktree-processes.test.ts pins those lines). Warn, never refuse: the seat is removed whatever the trees are, and a
// failed read is a warning line, never silence. No tmux: the seats' sessions have exited, so nothing is killed.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteDiscoveryRepository } from "../src/adapters/sqlite-discovery-repository.js";
import type { RigLifecycleService } from "../src/domain/rig-lifecycle-service.js";
import type { RigId } from "../src/domain/rig-id.js";
import type { NodeId } from "../src/domain/node-id.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SqliteRigDirectory } from "../src/adapters/sqlite-rig-directory.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { must } from "./helpers/must.js";

const LINE = "Worktree /r/.rig-worktrees/x (branch b) is left behind: OWNER_STOPPED, clean; its owner seat is not running and no process is inside; next: rig worktree gc --repo /r --merged --older-than 24h --into origin/main --dry-run";

describe("2kk9 U1: seat removal carries the worktrees it leaves behind", () => {
  let db: Database.Database;
  let composedRigRepo: ReturnType<typeof composeRigRepository>;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let asked: { nodeId: string; sessionNames: readonly string[] }[];

  beforeEach(() => {
    db = createFullTestDb();
    composedRigRepo = composeRigRepository(db); rigRepo = composedRigRepo.repository;
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    asked = [];
  });
  afterEach(() => db.close());

  type WorktreeWarnings = (rigId: RigId, nodeId: NodeId, sessionNames: readonly string[]) => Promise<string[]>;
  function lifecycle(worktreeWarnings: WorktreeWarnings): RigLifecycleService {
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    return composeRigLifecycleService(composedRigRepo, { host: fixedHostEnvironment(), sessionRecords: new SqliteSessionRecords(db),
      db, rigRecords: new SqliteRigRecords(db, composedRigRepo), rigDirectory: new SqliteRigDirectory(db), discoveryRepo: new SqliteDiscoveryRepository(db), eventBus,
      queueRepo: composeQueueRepository(db, eventBus, { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true }), worktreeWarnings });
  }
  function seat(rigId: RigId, logical: string, session: string, podId?: string) {
    const node = rigRepo.addNode(rigId, mintLogicalId(logical), { runtime: "codex", ...(podId ? { podId } : {}) });
    forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(node.id, mintSessionName(session)).id, "exited");
    return node;
  }

  it("rig remove: the seat is removed and its reply lists the trees, asked for this node and its session names", async () => {
    const rig = rigRepo.createRig("team");
    const node = seat(rig.id, "dev.impl2", "dev-impl2@team");
    const result = await lifecycle((_rig, nodeId, sessionNames) => { asked.push({ nodeId, sessionNames }); return Promise.resolve([LINE]); }).removeNode(rig.id, "dev.impl2");
    expect(result).toMatchObject({ ok: true, warnings: [LINE] });
    expect(asked.map((a) => a.nodeId)).toEqual([node.id]);
    expect(must(asked[0]).sessionNames).toContain("dev-impl2@team");
    expect(must(rigRepo.getRig(rig.id)).nodes).toHaveLength(0);
  });

  it("rig remove: a failed worktree read is a warning and the removal still happens", async () => {
    const rig = rigRepo.createRig("team");
    seat(rig.id, "dev.impl2", "dev-impl2@team");
    const result = await lifecycle(() => Promise.reject(new Error("inventory down"))).removeNode(rig.id, "dev.impl2");
    expect(result).toMatchObject({ ok: true, warnings: ["Could not inspect seat worktrees: inventory down"] });
    expect(must(rigRepo.getRig(rig.id)).nodes).toHaveLength(0);
  });

  it("rig shrink: each removed member carries its own trees", async () => {
    const rig = rigRepo.createRig("team");
    const pod = new SqlitePodRepository(db).createPod(rig.id, "dev", "Dev");
    const a = seat(rig.id, "dev.impl2", "dev-impl2@team", pod.id);
    seat(rig.id, "dev.impl3", "dev-impl3@team", pod.id);
    const result = await lifecycle((_rig, nodeId) => Promise.resolve(nodeId === a.id ? [LINE] : [])).shrinkPod(rig.id, pod.id);
    expect(result).toMatchObject({ ok: true });
    const outcomes = result.ok && "nodes" in result ? result.nodes : [];
    expect(outcomes.map((o) => [o.logicalId, o.warnings ?? []])).toEqual([["dev.impl2", [LINE]], ["dev.impl3", []]]);
  });
});
