import { SqliteNativePermissionRecords } from "../src/adapters/sqlite-native-permission-records.js";
import { testLifecycleDeps } from "./helpers/seat-persistence.js";
// workspaces-pocg.9.25b1: the questions SeatLifecycleService now asks its ports, pinned where they live. Each row seeds a case where a wrong
// answer is visible: two orderings that differ, a detached row against exited and superseded ones, a seat posture unlike its rig's, a
// saved selection for the runtime asked about, and a stored token with surrounding blanks.
import { describe, expect, it } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { seatPersistence } from "./helpers/seat-persistence.js";
import { testSeatStartupPorts } from "./helpers/seat-startup-ports.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { mockTmuxAdapter } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { NativePermissionStore } from "../src/domain/native-permission-store.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { seatId } from "../src/domain/seat/seat.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

function world() {
  const db = createFullTestDb();
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const records = new SqliteSessionRecords(db);
  const registry = new SessionRegistry(db, records);
  const rig = rigRepo.createRig("ports-rig");
  const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "codex", cwd: "/seat" });
  const session = (name: string, status: string, createdAt: string) => {
    const row = registry.registerSession(node.id, mintSessionName(name));
    db.prepare("UPDATE sessions SET status = ?, created_at = ? WHERE id = ?").run(status, createdAt, row.id);
    return row.id;
  };
  return { db, rigRepo, records, registry, rig, node, session };
}

describe("SessionRecords: the lifecycle's session questions", () => {
  it("sessionsOfSeat orders by id or by creation time; the creation order here matches neither id order", () => {
    const w = world();
    try {
      // ids ascend first, second, third; creation runs second, first, third: unlike id ascending AND id descending.
      const first = w.session("a@ports-rig", "running", "2026-01-02 00:00:00");
      const second = w.session("b@ports-rig", "running", "2026-01-01 00:00:00");
      const third = w.session("c@ports-rig", "running", "2026-01-03 00:00:00");
      expect(w.records.sessionsOfSeat(w.node.id, "id").map((s) => s.id)).toEqual([first, second, third]);
      expect(w.records.sessionsOfSeat(w.node.id, "creation").map((s) => s.id)).toEqual([second, first, third]);
    } finally { w.db.close(); }
  });

  it("unretiredSessionIdsOf keeps a detached row and leaves exited and superseded ones out", () => {
    const w = world();
    try {
      const detached = w.session("a@ports-rig", "detached", "2026-01-01 00:00:00");
      w.session("b@ports-rig", "exited", "2026-01-01 00:00:01");
      w.session("c@ports-rig", "superseded", "2026-01-01 00:00:02");
      const running = w.session("d@ports-rig", "running", "2026-01-01 00:00:03");
      expect(w.records.unretiredSessionIdsOf(w.node.id).sort()).toEqual([detached, running].sort());
    } finally { w.db.close(); }
  });

  it("liveSessionsOfSeatExcept leaves the excepted row out", () => {
    const w = world();
    try {
      const keep = w.session("a@ports-rig", "running", "2026-01-01 00:00:00");
      const other = w.session("b@ports-rig", "idle", "2026-01-01 00:00:01");
      expect(w.records.liveSessionsOfSeatExcept(w.node.id, keep).map((s) => s.id)).toEqual([other]);
    } finally { w.db.close(); }
  });

  it("resumeRotationRecorded matches only the exact recorded rotation", () => {
    const w = world();
    try {
      const id = w.session("a@ports-rig", "running", "2026-01-01 00:00:00");
      w.db.prepare("UPDATE sessions SET resume_token = 'new-id', resume_rotated_from = 'old-id' WHERE id = ?").run(id);
      expect(w.records.resumeRotationRecorded(id, "new-id", "old-id")).toBe(true);
      expect(w.records.resumeRotationRecorded(id, "new-id", "other-id")).toBe(false);
      expect(w.records.resumeRotationRecorded(id, null, "old-id")).toBe(false);
    } finally { w.db.close(); }
  });
});

describe("SeatReader: the lifecycle's seat questions", () => {
  it("declaredLaunchPosture keeps the seat's posture apart from its rig's", () => {
    const w = world();
    try {
      w.db.prepare("UPDATE nodes SET policy_launch_posture = 'full_bypass' WHERE id = ?").run(w.node.id);
      w.db.prepare("UPDATE rigs SET rig_policy_launch_posture = 'floor' WHERE id = ?").run(w.rig.id);
      expect(new SqliteSeatReader(w.db).declaredLaunchPosture(seatId(w.rig.id, w.node.logicalId))).toEqual({ seat: "full_bypass", rig: "floor" });
    } finally { w.db.close(); }
  });

  it("permissionLaunchOverride answers the saved selection for the runtime asked about", () => {
    const w = world();
    try {
      new NativePermissionStore(new SqliteNativePermissionRecords(w.db)).write(w.node.id, { runtime: "codex", mode: "full_bypass" }, "operator", "pin");
      expect(new SqliteSeatReader(w.db).permissionLaunchOverride(seatId(w.rig.id, w.node.logicalId), "codex"))
        .toMatchObject({ launchPosture: "full_bypass", kernelAuthority: false });
    } finally { w.db.close(); }
  });

  it("launchDeclaration carries what the seat declares", () => {
    const w = world();
    try {
      w.db.prepare("UPDATE nodes SET agent_ref = 'agent:x', profile = 'p1' WHERE id = ?").run(w.node.id);
      expect(new SqliteSeatReader(w.db).launchDeclaration(seatId(w.rig.id, w.node.logicalId)))
        .toEqual({ runtime: "codex", cwd: "/seat", agentRef: "agent:x", profile: "p1" });
    } finally { w.db.close(); }
  });
});

describe("the per-seat Claude home: supported only where the store keeps it (9.25b1 review R10)", () => {
  it("claudeHomeSupported answers the column's presence", () => {
    const w = world();
    try {
      expect(new SqliteSeatReader(w.db).claudeHomeSupported()).toBe(true);
      w.db.exec("ALTER TABLE nodes DROP COLUMN claude_config_dir");
      expect(new SqliteSeatReader(w.db).claudeHomeSupported()).toBe(false);
    } finally { w.db.close(); }
  });

  it("setClaudeHome on a store without the column refuses claude_home_unavailable and writes nothing", async () => {
    const w = world();
    try {
      w.rigRepo.addNode(w.rig.id, mintLogicalId("dev.claude"), { runtime: "claude-code", cwd: "/seat" });
      w.db.exec("ALTER TABLE nodes DROP COLUMN claude_config_dir");
      const service = new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(w.db), ...testSeatStartupPorts(w.db), seatWriter: new SqliteSeatWriter(w.db, w.registry), host: fixedHostEnvironment(),
        inventory: inventoryOver(w.db), rigRepo: w.rigRepo, sessionRecords: w.records, eventBus: new EventBus(w.db, new SqliteRigEventLog(w.db)), tmuxAdapter: mockTmuxAdapter() }));
      const result = await service.setClaudeHome({ seatRef: "dev.claude@ports-rig", dir: "/srv/claude-home", reason: "pin" });
      expect(result).toMatchObject({ ok: false, code: "claude_home_unavailable" });
      expect((result as { message: string }).message).toMatch(/^This daemon's database has no per-seat Claude home \(checked: nodes\.claude_config_dir column\)/);
      expect((w.db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n).toBe(0);
    } finally { w.db.close(); }
  });
});

describe("SeatLifecycleService: the stored resume token it acts on", () => {
  it("is trimmed, and a blank one is none", () => {
    const w = world();
    try {
      const service = new SeatLifecycleService(testLifecycleDeps({ ...seatPersistence(w.db), ...testSeatStartupPorts(w.db), seatWriter: new SqliteSeatWriter(w.db, w.registry), host: fixedHostEnvironment(),
        inventory: inventoryOver(w.db), rigRepo: w.rigRepo, sessionRecords: w.records, eventBus: new EventBus(w.db, new SqliteRigEventLog(w.db)), tmuxAdapter: mockTmuxAdapter() }));
      const tokenOf = Reflect.get(service, "sessionResumeToken") as (sessionId: string) => string | null;
      const padded = w.session("a@ports-rig", "running", "2026-01-01 00:00:00");
      const blank = w.session("b@ports-rig", "running", "2026-01-01 00:00:01");
      w.db.prepare("UPDATE sessions SET resume_token = '  tok-1  ' WHERE id = ?").run(padded);
      w.db.prepare("UPDATE sessions SET resume_token = '   ' WHERE id = ?").run(blank);
      expect(tokenOf.call(service, padded)).toBe("tok-1");
      expect(tokenOf.call(service, blank)).toBeNull();
    } finally { w.db.close(); }
  });
});
