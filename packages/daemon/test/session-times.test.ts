import { systemClock } from "../src/adapters/system-clock.js";
import { describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqlitePodRepository } from "../src/adapters/sqlite-pod-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { RigSpecExporter } from "../src/domain/rigspec-exporter.js";
import { KernelBootTracker } from "../src/domain/kernel-boot-tracker.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { NodeId } from "../src/domain/node-id.js";
import type { RigId } from "../src/domain/rig-id.js";
import { must } from "./helpers/must.js";

// workspaces-pocg.15 (slice: Session times). Session.createdAt, lastSeenAt and startupCompletedAt carry the stored text verbatim
// (TimeText) from SqliteSessionRecords: every read path keeps the session and its spelling, and a Session serialized (a snapshot's
// sessions, a graph) is the stored text. The two decision readers keep comparing createdAt as text, exactly as the base (CoS go,
// 15:56Z): KernelBootTracker's newest session per node (`>` and `===`) and RigSpecExporter's newest restorePolicy (localeCompare).

interface Fixture { db: Database.Database; records: SqliteSessionRecords; rigRepo: RigRepository; rigId: RigId; nodeId: NodeId }

function fixture(rigName = "r01"): Fixture {
  const db = createFullTestDb();
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = rigRepo.createRig(rigName);
  const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code" });
  return { db, records: new SqliteSessionRecords(db), rigRepo, rigId: rig.id, nodeId: node.id };
}

// A session row for the node, its three times then written as raw text, so a row can hold any text a hand or an old writer left.
function storeSession(f: Fixture, name: string, times: { createdAt: string; lastSeenAt?: string | null; startupCompletedAt?: string | null }, extra: { restorePolicy?: string; startupStatus?: string } = {}): string {
  const session = f.records.registerSession(f.nodeId, mintSessionName(name));
  f.db.prepare("UPDATE sessions SET created_at = ?, last_seen_at = ?, startup_completed_at = ?, restore_policy = COALESCE(?, restore_policy), startup_status = COALESCE(?, startup_status) WHERE id = ?")
    .run(times.createdAt, times.lastSeenAt ?? null, times.startupCompletedAt ?? null, extra.restorePolicy ?? null, extra.startupStatus ?? null, session.id);
  return session.id;
}

const SPELLINGS = [
  ["SQLite's UTC datetime text", "2026-07-02 12:00:00"],
  ["canonical ISO", "2026-07-02T12:00:00.123Z"],
  ["ISO without milliseconds", "2026-07-02T12:00:00Z"],
  ["an offset spelling", "2026-07-02T13:00:00+01:00"],
  ["text with no reading as a moment", "not a time"],
] as const;

// Pairs ordered by text, not by time: in each, `later` sorts after `earlier` as text (by `>` and by localeCompare), while as a
// moment it is earlier, equal, or has no reading. A reader that parsed the times would pick the other row.
const TEXT_ORDER = [
  ["SQLite text then ISO an hour earlier (' ' < 'T')", "2026-07-02 12:00:00", "2026-07-02T11:00:00Z"],
  ["ISO then the same moment with an offset ('12' < '13')", "2026-07-02T12:00:00Z", "2026-07-02T13:00:00+01:00"],
  ["a time then text with no reading ('2' < 'n')", "2026-07-02 12:00:00", "not a time"],
  ["text with no reading then a time ('1' < '2')", "1 is not a time", "2026-07-02 12:00:00"],
] as const;

describe("Session times keep the stored text (workspaces-pocg.15)", () => {
  it("a new session reads back the column DEFAULT in SQLite's own spelling, with no lastSeenAt or startupCompletedAt yet", () => {
    const f = fixture();
    try {
      const created = f.records.registerSession(f.nodeId, mintSessionName("r01-impl"));
      const stored = f.db.prepare("SELECT created_at, last_seen_at, startup_completed_at FROM sessions WHERE id = ?").get(created.id) as { created_at: string; last_seen_at: string | null; startup_completed_at: string | null };
      expect(created.createdAt).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
      expect(created.createdAt).toBe(stored.created_at);
      expect([stored.last_seen_at, stored.startup_completed_at]).toEqual([null, null]);
      expect([created.lastSeenAt, created.startupCompletedAt]).toEqual([null, null]);
    } finally { f.db.close(); }
  });

  it.each(SPELLINGS)("a session whose three times are stored as %s is kept by every read path and serialized verbatim", (_label, text) => {
    const f = fixture();
    try {
      storeSession(f, "r01-impl", { createdAt: text, lastSeenAt: text, startupCompletedAt: text });
      const read = [...f.records.sessionsOfRig(f.rigId), ...new SessionRegistry(f.records).getSessionsForRig(f.rigId)];
      expect(read).toHaveLength(2);
      for (const session of read) {
        expect([session.createdAt, session.lastSeenAt, session.startupCompletedAt]).toEqual([text, text, text]);
        const served = JSON.parse(JSON.stringify(session)) as { createdAt: unknown; lastSeenAt: unknown; startupCompletedAt: unknown };
        expect([served.createdAt, served.lastSeenAt, served.startupCompletedAt]).toEqual([text, text, text]);
      }
    } finally { f.db.close(); }
  });

  it("a session with no lastSeenAt or startupCompletedAt reads back null for both", () => {
    const f = fixture();
    try {
      storeSession(f, "r01-impl", { createdAt: "2026-07-02 12:00:00", lastSeenAt: null, startupCompletedAt: null });
      const [session] = f.records.sessionsOfRig(f.rigId);
      expect(session?.lastSeenAt).toBeNull();
      expect(session?.startupCompletedAt).toBeNull();
    } finally { f.db.close(); }
  });

  it.each(TEXT_ORDER)("KernelBootTracker takes the node's newest session by createdAt as text, as the base: %s", (_label, earlier, later) => {
    const f = fixture("kernel");
    try {
      storeSession(f, "r01-impl-a", { createdAt: later }, { startupStatus: "ready" });
      storeSession(f, "r01-impl-b", { createdAt: earlier }, { startupStatus: "failed" });
      const tracker = new KernelBootTracker({ clock: systemClock, eventBus: new EventBus(new SqliteRigEventLog(f.db)), sessionRecords: f.records, rigRepo: f.rigRepo, degradedTimeoutMs: 0 });
      const agents = tracker.getStatus().agents;
      expect(agents.map((a) => [a.sessionName, a.startupStatus])).toEqual([["r01-impl-a", "ready"]]);
      tracker.stop();
    } finally { f.db.close(); }
  });

  // verify-qa FAIL F1: two sessions of one node whose createdAt text is equal; the base breaks the tie by id (`===` then `s.id > prior.id`).
  // The ids are set by hand, and the larger one is stored first in one row and second in the other, so the pin does not rest on the
  // order the store returns equal times in.
  it.each([
    ["the larger id stored first", ["s-2", "s-1"]],
    ["the larger id stored second", ["s-1", "s-2"]],
  ] as const)("KernelBootTracker breaks a createdAt text tie by the larger id, as the base: %s", (_label, ids) => {
    const f = fixture("kernel");
    try {
      const names = ["r01-impl-a", "r01-impl-b"];
      ids.forEach((id, i) => {
        const stored = storeSession(f, must(names[i]), { createdAt: "2026-07-02 12:00:00" }, { startupStatus: id === "s-2" ? "ready" : "failed" });
        f.db.prepare("UPDATE sessions SET id = ? WHERE id = ?").run(id, stored);
      });
      const tracker = new KernelBootTracker({ clock: systemClock, eventBus: new EventBus(new SqliteRigEventLog(f.db)), sessionRecords: f.records, rigRepo: f.rigRepo, degradedTimeoutMs: 0 });
      const agents = tracker.getStatus().agents;
      expect(agents.map((a) => [a.sessionName, a.startupStatus])).toEqual([[names[ids.indexOf("s-2")], "ready"]]);
      tracker.stop();
    } finally { f.db.close(); }
  });

  // verify-qa FAIL F2: the pod-aware export path (a rig with pods) sorts by createdAt text too, separately from the legacy path above.
  it.each(TEXT_ORDER)("RigSpecExporter on a rig with pods takes the member's newest restorePolicy by createdAt as text, as the base: %s", (_label, earlier, later) => {
    const db = createFullTestDb();
    try {
      const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
      const podRepo = new SqlitePodRepository(db);
      const rig = rigRepo.createRig("r01");
      const pod = podRepo.createPod(rig.id, "dev", "Dev", { summary: "dev pod" });
      const node = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { runtime: "claude-code", podId: pod.id, agentRef: "local:agents/impl", profile: "default", cwd: "." });
      const f: Fixture = { db, records: new SqliteSessionRecords(db), rigRepo, rigId: rig.id, nodeId: node.id };
      storeSession(f, "r01-impl-a", { createdAt: later }, { restorePolicy: "checkpoint_only" });
      storeSession(f, "r01-impl-b", { createdAt: earlier }, { restorePolicy: "relaunch_fresh" });
      const sessionRegistry = new SessionRegistry(f.records);
      const spec = new RigSpecExporter({ rigRepo, sessionRegistry, sessionRecords: f.records, podRepo }).exportRig(rig.id);
      if (!("pods" in spec)) throw new Error("expected a pod-aware spec for a rig with pods");
      expect(spec.pods.flatMap((p) => p.members.map((m) => m.restorePolicy))).toEqual(["checkpoint_only"]);
    } finally { db.close(); }
  });

  it.each(TEXT_ORDER)("RigSpecExporter takes the node's newest restorePolicy by createdAt as text, as the base: %s", (_label, earlier, later) => {
    const f = fixture();
    try {
      storeSession(f, "r01-impl-a", { createdAt: later }, { restorePolicy: "checkpoint_only" });
      storeSession(f, "r01-impl-b", { createdAt: earlier }, { restorePolicy: "relaunch_fresh" });
      const sessionRegistry = new SessionRegistry(f.records);
      const spec = new RigSpecExporter({ rigRepo: f.rigRepo, sessionRegistry, sessionRecords: f.records }).exportRig(f.rigId);
      if ("pods" in spec) throw new Error("expected a legacy spec for a rig with no pods");
      expect(spec.nodes.map((n) => n.restorePolicy)).toEqual(["checkpoint_only"]);
    } finally { f.db.close(); }
  });
});
