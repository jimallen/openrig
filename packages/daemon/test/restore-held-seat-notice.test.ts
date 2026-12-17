// workspaces-l6g3: a restore that leaves a seat failed, awaiting a decision or parked tells the rig's Chief of Staff and the operator, beyond the caller's
// output. Production entrypoint: startup.ts builds `restoreHeldSeatNotifier` and hands it to the RestoreOrchestrator (`notifyHeldSeats`), which calls it
// once the restore result is final.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { restoreHeldSeatNotice, restoreHeldSeatNotifier, RESTORE_HELD_SEAT_OPERATOR } from "../src/domain/restore-held-seat-notice.js";
import { SqliteRigTopologyFacts } from "../src/adapters/sqlite-rig-topology-facts.js";
import type { RestoreNodeResult, RestoreResult } from "../src/domain/restore-result.js";
import type { QueueCreateInput } from "../src/domain/queue-repository.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

function node(logicalId: string, status: RestoreNodeResult["status"], extra: Partial<RestoreNodeResult> = {}): RestoreNodeResult {
  return { nodeId: mintNodeId(`n-${logicalId}`), logicalId: mintLogicalId(logicalId), status, ...extra };
}
function result(nodes: RestoreNodeResult[], rigResult: RestoreResult["rigResult"] = "partially_restored"): RestoreResult {
  return { snapshotId: "snap-1", preRestoreSnapshotId: null, rigResult, nodes, warnings: [] };
}

describe("restoreHeldSeatNotice (pure)", () => {
  it("names every held seat with its status and error (the remedy rides in the error)", () => {
    const notice = restoreHeldSeatNotice("eztrack", "snap-1", 41, result([
      node("exec.cos", "failed", { error: "Claude resume failed: the conversation is running as a Claude background session (7bb58631). Run `claude stop 7bb58631`" }),
      node("build.impl", "awaiting-decision", { error: "Original session unresumable" }),
      node("verify.qa", "attention_required"),
      node("build.ux", "resumed"),
    ]));
    expect(notice?.seats).toEqual(["exec.cos", "build.impl", "verify.qa"]);
    expect(notice?.summary).toBe("restore of eztrack left 3 seats not running: exec.cos, build.impl, verify.qa");
    expect(notice?.body).toContain("- exec.cos: failed: Claude resume failed: the conversation is running as a Claude background session (7bb58631). Run `claude stop 7bb58631`");
    expect(notice?.body).toContain("- build.impl: awaiting-decision: Original session unresumable");
    expect(notice?.body).toContain("- verify.qa: attention_required: no detail recorded");
    expect(notice?.body).not.toContain("build.ux");
    expect(notice?.itemId).toBe("restore-held-snap-1-a41");
    expect(notice?.body).toContain("(snapshot snap-1, attempt 41)");
  });

  it("control: a restore whose every seat runs files nothing", () => {
    expect(restoreHeldSeatNotice("eztrack", "snap-1", 41, result([node("a.b", "resumed"), node("c.d", "fresh-primed"), node("e.f", "rebuilt")], "fully_restored"))).toBeNull();
    expect(restoreHeldSeatNotice("eztrack", "snap-1", 41, result([]))).toBeNull();
  });
});

describe("restoreHeldSeatNotifier", () => {
  let db: Database.Database;
  let rigs: RigRepository;
  let sessions: SessionRegistry;
  beforeEach(() => { db = createFullTestDb(); rigs = new RigRepository(new SqliteRigRepositoryRecords(db)); sessions = new SessionRegistry(new SqliteSessionRecords(db)); });
  afterEach(() => db.close());

  function queue() {
    const rows: Map<string, QueueCreateInput> = new Map();
    return { rows, create: vi.fn((input: QueueCreateInput) => { rows.set(input.qitemId as string, input); return Promise.resolve({}); }), getById: (id: string) => rows.get(id) };
  }
  function eztrack() {
    const r = rigs.createRig("eztrack");
    const cos = rigs.addNode(r.id, mintLogicalId("exec.cos"), { runtime: "claude-code" });
    const impl = rigs.addNode(r.id, mintLogicalId("build.impl"), { runtime: "claude-code" });
    sessions.registerSession(cos.id, mintSessionName("exec-cos@eztrack"));
    sessions.registerSession(impl.id, mintSessionName("build-impl@eztrack"));
    rigs.addEdge(r.id, mintNodeId(cos.id), mintNodeId(impl.id), "delegates_to");
    return r;
  }
  const held = result([node("build.impl", "failed", { error: "boom" })]);

  it("files one item to the rig's Chief of Staff and one to the operator, from daemon@kernel", async () => {
    const r = eztrack(); const q = queue();
    await restoreHeldSeatNotifier({ topology: new SqliteRigTopologyFacts(db), queue: q, rigNameOf: () => "eztrack" })(r.id, "snap-1", 41, held);
    expect([...q.rows.values()].map((i) => [i.destinationSession, i.sourceSession, i.qitemId])).toEqual([
      ["exec-cos@eztrack", "daemon@kernel", "restore-held-snap-1-a41-cos"],
      [RESTORE_HELD_SEAT_OPERATOR, "daemon@kernel", "restore-held-snap-1-a41-operator"],
    ]);
    expect([...q.rows.values()][0]?.body).toContain("- build.impl: failed: boom");
  });

  it("one restore attempt delivered twice is one item per destination", async () => {
    const r = eztrack(); const q = queue(); const notify = restoreHeldSeatNotifier({ topology: new SqliteRigTopologyFacts(db), queue: q, rigNameOf: () => "eztrack" });
    await notify(r.id, "snap-1", 41, held); await notify(r.id, "snap-1", 41, held);
    expect(q.create).toHaveBeenCalledTimes(2);
  });

  // verify-sec F1 (l6g3 fix 2): a later attempt of the SAME snapshot that holds seats again must tell them again (Jim retried one auto-pre-down snapshot several
  // times; each failure needed telling). The key is the restore.started event seq, not the snapshot.
  it("two attempts of one snapshot are two notices per destination", async () => {
    const r = eztrack(); const q = queue(); const notify = restoreHeldSeatNotifier({ topology: new SqliteRigTopologyFacts(db), queue: q, rigNameOf: () => "eztrack" });
    await notify(r.id, "snap-1", 41, held); await notify(r.id, "snap-1", 57, held);
    expect(q.create).toHaveBeenCalledTimes(4);
    expect([...q.rows.keys()].sort()).toEqual([
      "restore-held-snap-1-a41-cos", "restore-held-snap-1-a41-operator", "restore-held-snap-1-a57-cos", "restore-held-snap-1-a57-operator",
    ]);
    await notify(r.id, "snap-1", 57, held);
    expect(q.create).toHaveBeenCalledTimes(4);
  });

  it("a rig with no Chief of Staff still tells the operator; a destination that throws does not cost the other", async () => {
    const lone = rigs.createRig("lone"); rigs.addNode(lone.id, mintLogicalId("a.b"), { runtime: "claude-code" }); rigs.addNode(lone.id, mintLogicalId("c.d"), { runtime: "claude-code" });
    const q = queue(); const log = vi.fn();
    await restoreHeldSeatNotifier({ topology: new SqliteRigTopologyFacts(db), queue: q, rigNameOf: () => "lone", log })(lone.id, "snap-1", 41, held);
    expect([...q.rows.values()].map((i) => i.destinationSession)).toEqual([RESTORE_HELD_SEAT_OPERATOR]);
    const r = eztrack(); const failing = queue();
    failing.create.mockImplementationOnce(() => Promise.reject(new Error("queue closed")));
    await restoreHeldSeatNotifier({ topology: new SqliteRigTopologyFacts(db), queue: failing, rigNameOf: () => "eztrack", log })(r.id, "snap-2", 41, held);
    expect([...failing.rows.values()].map((i) => i.destinationSession)).toEqual([RESTORE_HELD_SEAT_OPERATOR]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining("could not tell exec-cos@eztrack: queue closed"));
  });

  it("files nothing for a restore that held no seat", async () => {
    const r = eztrack(); const q = queue();
    await restoreHeldSeatNotifier({ topology: new SqliteRigTopologyFacts(db), queue: q, rigNameOf: () => "eztrack" })(r.id, "snap-1", 41, result([node("build.impl", "resumed")], "fully_restored"));
    expect(q.create).not.toHaveBeenCalled();
  });
});

describe("RestoreOrchestrator hands a finished restore to notifyHeldSeats", () => {
  it("a seat stopped awaiting a decision reaches the notifier with its status; a restore that holds nothing still calls it with a clean result", async () => {
    const db = createFullTestDb();
    try {
      const tmux = mockTmuxAdapter();
      const seen: RestoreResult[] = [];
      const attempts: number[] = [];
      const setup = createTestApp(db, { tmux, wireRuntimeAdapters: true, notifyHeldSeats: (_rig, _snap, attempt, res) => { attempts.push(attempt); seen.push(res); } });
      const rig = setup.rigRepo.createRig("held-rig");
      db.prepare("INSERT INTO pods (id, rig_id, label) VALUES (?, ?, ?)").run("pod", rig.id, "Dev");
      const n = setup.rigRepo.addNode(rig.id, mintLogicalId("dev.worker"), { runtime: "claude-code", podId: "pod", cwd: "/tmp" });
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'claude-code')").run(n.id);
      const row = setup.sessionRegistry.registerSession(n.id, mintSessionName("dev-worker@held-rig"));
      updateResumeToken(setup.sessionRegistry, row.id, "claude_id", "00000000-0000-4000-8000-000000000005", "hook");
      const snapshot = setup.snapshotCapture.captureSnapshot(rig.id, "manual");
      const out = await setup.restoreOrchestrator.restore(snapshot.id, { adapters: {} });
      expect(out.ok).toBe(true);
      expect(seen).toHaveLength(1);
      expect(must(seen[0]).nodes.map((x) => x.status)).toContain("awaiting-decision");
      // the attempt id the notifier is given is the persisted restore.started event seq, and a second restore of the same snapshot is a new attempt
      const started = () => (db.prepare("SELECT seq FROM events WHERE type = 'restore.started' ORDER BY seq").all() as { seq: number }[]).map((e) => e.seq);
      expect(attempts).toEqual(started());
      await setup.restoreOrchestrator.restore(snapshot.id, { adapters: {} });
      expect(started()).toHaveLength(2);
      expect(attempts).toEqual(started());
      expect(new Set(attempts).size).toBe(2);
    } finally { db.close(); }
  });
});
