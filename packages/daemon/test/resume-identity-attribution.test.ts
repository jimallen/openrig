// workspaces-sl1 (verify-qa2 FAIL, build-arch seam verdict): a session row's resume token is only ever a conversation id reported by
// that row's own occupant. The hook write is decided in ONE place, SessionRegistry, for every runtime:
// - a hook naming a SUPERSEDED occupant generation (registered, no longer current) writes nothing (F1's route half);
// - a forked seat never takes an id another row holds, Claude and Codex included (F2: the Codex route took the fork parent's id);
// - a hook naming the current generation, or none at all (adopted seats carry none), keeps today's behaviour;
// - a hook naming a generation not registered yet (a launch's first hook races its registration, and the Claude/Codex relay never
//   re-sends) is held for that registration while the launch is in flight (the seat-handover-sources and node-launcher rows), refused
//   once the daemon has forgotten the launch while the node has a current tenure (a restart mid-launch fails closed), and written as
//   today on a node with no tenure at all (a first-ever launch).
import { describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import type { NodeId } from "../src/domain/node-id.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { updateResumeToken } from "./helpers/update-resume-token.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const RUNTIMES = [
  { runtime: "claude-code", resumeType: "claude_id", parent: "0f6cf1cc-9c4e-4f7e-9d38-1c1f80f9e001", own: "0f6cf1cc-9c4e-4f7e-9d38-1c1f80f9e002" },
  { runtime: "codex", resumeType: "codex_id", parent: "parent-thread-0001", own: "own-thread-0002" },
] as const;
const SEAT = "dev-worker@attr";
const RETIREE_GEN = "11111111-1111-4111-8111-111111111111";
const SUCCESSOR_GEN = "22222222-2222-4222-8222-222222222222";

interface Row { id: string; status: string; resume_token: string | null }

/** A seat handed over once: the retiree's row (superseded, its own id) and the successor's running row (no id yet), with the
 *  retiree's generation minted first and the successor's current. `forked` marks the node a fork whose own id is pending. */
function handedOver(runtime: string, resumeType: string, retireeId: string, forked: boolean) {
  const db: Database.Database = createFullTestDb();
  const rig = new RigRepository(new SqliteRigRepositoryRecords(db)).createRig("attr");
  const node = new RigRepository(new SqliteRigRepositoryRecords(db)).addNode(rig.id, mintLogicalId("dev.worker"), { runtime });
  const reg = new SessionRegistry(new SqliteSessionRecords(db));
  const retiree = reg.registerSession(node.id, mintSessionName(SEAT), "initial", RETIREE_GEN);
  updateResumeToken(reg, retiree.id, resumeType, retireeId, "hook");
  forceSessionStatus(reg, retiree.id, "superseded");
  const successor = reg.registerSession(node.id, mintSessionName(SEAT), "handover", SUCCESSOR_GEN);
  forceSessionStatus(reg, successor.id, "running");
  if (forked) db.prepare("UPDATE nodes SET continuity_outcome = 'forked' WHERE id = ?").run(node.id);
  const { app, launchGenerations: launches } = createTestApp(db, { activityHookToken: "tok" });
  const post = async (runtimeName: string, sessionId: string, generation?: string) => {
    const res = await app.request("/api/activity/hooks", {
      method: "POST",
      headers: { "content-type": "application/json", "x-openrig-activity-token": "tok" },
      body: JSON.stringify({ eventFamily: "session_identity", sessionName: SEAT, runtime: runtimeName, sessionId, ...(generation ? { generation } : {}) }),
    });
    const body = (await res.json()) as { tokenPersisted?: unknown };
    return { status: res.status, tokenPersisted: body.tokenPersisted };
  };
  const rows = () => db.prepare("SELECT id, status, resume_token FROM sessions ORDER BY id").all() as Row[];
  return { db, reg, launches, post, rows, retireeId: retiree.id, successorId: successor.id };
}

describe("workspaces-sl1: the resume-id write is decided once, for every runtime", () => {
  for (const { runtime, resumeType, parent, own } of RUNTIMES) {
    describe(runtime, () => {
      it("F2: a forked seat's running row never takes the fork parent's id, which another row holds", async () => {
        const f = handedOver(runtime, resumeType, parent, true);
        try {
          expect(await f.post(runtime, parent, SUCCESSOR_GEN)).toEqual({ status: 200, tokenPersisted: false });
          expect(must(f.rows().find((r) => r.id === f.successorId)).resume_token).toBeNull();
          expect(must(f.rows().find((r) => r.id === f.retireeId)).resume_token, "the parent's own row keeps its id").toBe(parent);
        } finally { f.db.close(); }
      });

      it("F2, with no generation on the hook: the same refusal", async () => {
        const f = handedOver(runtime, resumeType, parent, true);
        try {
          expect((await f.post(runtime, parent)).tokenPersisted).toBe(false);
          expect(must(f.rows().find((r) => r.id === f.successorId)).resume_token).toBeNull();
        } finally { f.db.close(); }
      });

      it("control: a forked seat takes its OWN new id", async () => {
        const f = handedOver(runtime, resumeType, parent, true);
        try {
          expect(await f.post(runtime, own, SUCCESSOR_GEN)).toEqual({ status: 200, tokenPersisted: true });
          expect(must(f.rows().find((r) => r.id === f.successorId)).resume_token).toBe(own);
        } finally { f.db.close(); }
      });

      it("F1, route half: a late hook from the SUPERSEDED retiree generation writes nothing anywhere", async () => {
        const f = handedOver(runtime, resumeType, parent, false);
        try {
          const before = f.rows();
          expect(await f.post(runtime, own, RETIREE_GEN)).toEqual({ status: 200, tokenPersisted: false });
          expect(f.rows()).toEqual(before);
        } finally { f.db.close(); }
      });

      it("control: the current generation's hook lands on the running row", async () => {
        const f = handedOver(runtime, resumeType, parent, false);
        try {
          expect((await f.post(runtime, own, SUCCESSOR_GEN)).tokenPersisted).toBe(true);
          expect(must(f.rows().find((r) => r.id === f.successorId)).resume_token).toBe(own);
        } finally { f.db.close(); }
      });

      it("control: a hook naming no generation (an adopted seat) is written as today", async () => {
        const f = handedOver(runtime, resumeType, parent, false);
        try {
          expect((await f.post(runtime, own)).tokenPersisted).toBe(true);
          expect(must(f.rows().find((r) => r.id === f.successorId)).resume_token).toBe(own);
        } finally { f.db.close(); }
      });

      it("restart mid-launch: a generation the node neither registered nor has in flight, while it has a current tenure, writes nothing", async () => {
        const f = handedOver(runtime, resumeType, parent, false);
        try {
          const before = f.rows();
          expect(await f.post(runtime, own, "33333333-3333-4333-8333-333333333333")).toEqual({ status: 200, tokenPersisted: false });
          expect(f.rows()).toEqual(before);
        } finally { f.db.close(); }
      });

      // verify-qa2 (second review, F3): an unreadable ledger fails closed on a node with any session history; only a node with no
      // tenure AND no prior session row is a first-ever launch, written as today.
      it("an unreadable occupant ledger on a node with session history refuses the write (fail closed)", async () => {
        const f = handedOver(runtime, resumeType, parent, false);
        try {
          f.db.exec("DROP TABLE occupant_tenures");
          const before = f.rows();
          expect(await f.post(runtime, own, RETIREE_GEN)).toEqual({ status: 200, tokenPersisted: false });
          expect(f.rows()).toEqual(before);
        } finally { f.db.close(); }
      });

      it("an unreadable occupant ledger on a first-ever launch (the node's only row) is written as today", async () => {
        const db: Database.Database = createFullTestDb();
        try {
          const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
          const node = repo.addNode(repo.createRig("attr").id, mintLogicalId("dev.worker"), { runtime });
          db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('01FIRSTROW', ?, ?, 'running')").run(node.id, SEAT);
          db.exec("DROP TABLE occupant_tenures");
          const { app } = createTestApp(db, { activityHookToken: "tok" });
          const res = await app.request("/api/activity/hooks", {
            method: "POST",
            headers: { "content-type": "application/json", "x-openrig-activity-token": "tok" },
            body: JSON.stringify({ eventFamily: "session_identity", sessionName: SEAT, runtime, sessionId: own, generation: "55555555-5555-4555-8555-555555555555" }),
          });
          expect(((await res.json()) as { tokenPersisted?: unknown }).tokenPersisted).toBe(true);
          expect((db.prepare("SELECT resume_token FROM sessions WHERE id = '01FIRSTROW'").get() as { resume_token: string | null }).resume_token).toBe(own);
        } finally { db.close(); }
      });

      it("a pre-ledger node with history (no tenure row, the ledger readable): an unregistered generation is written as today", async () => {
        const db: Database.Database = createFullTestDb();
        try {
          const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
          const node = repo.addNode(repo.createRig("attr").id, mintLogicalId("dev.worker"), { runtime });
          db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('01ROW1OLD', ?, ?, 'exited')").run(node.id, SEAT);
          db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('01ROW2NEW', ?, ?, 'running')").run(node.id, SEAT);
          const { app } = createTestApp(db, { activityHookToken: "tok" });
          const res = await app.request("/api/activity/hooks", {
            method: "POST",
            headers: { "content-type": "application/json", "x-openrig-activity-token": "tok" },
            body: JSON.stringify({ eventFamily: "session_identity", sessionName: SEAT, runtime, sessionId: own, generation: "66666666-6666-4666-8666-666666666666" }),
          });
          // CoS (2026-11-21): nothing backfills tenures, so refusing here would refuse such a seat's hooks until its next registration.
          expect(((await res.json()) as { tokenPersisted?: unknown }).tokenPersisted).toBe(true);
          expect(new SessionRegistry(new SqliteSessionRecords(db)).currentOccupantTenure(node.id)).toBeNull();
          expect(db.prepare("SELECT id, resume_token FROM sessions ORDER BY id").all()).toEqual([
            { id: "01ROW1OLD", resume_token: null }, { id: "01ROW2NEW", resume_token: own }]);
        } finally { db.close(); }
      });

      // verify-qa2 (second review, F1): a fork state that cannot be read must not let a held id through. The refusal of an id another
      // row holds needs no fork state, so it still applies; if even that cannot be read, nothing is written (fail closed).
      it("fork state unreadable (no nodes.continuity_outcome): an id another row holds is still refused", async () => {
        const f = handedOver(runtime, resumeType, parent, true);
        try {
          f.db.exec("ALTER TABLE nodes DROP COLUMN continuity_outcome");
          expect(await f.post(runtime, parent, SUCCESSOR_GEN)).toEqual({ status: 200, tokenPersisted: false });
          expect(must(f.rows().find((r) => r.id === f.successorId)).resume_token).toBeNull();
          expect(must(f.rows().find((r) => r.id === f.retireeId)).resume_token).toBe(parent);
        } finally { f.db.close(); }
      });

      it("control: fork state unreadable, the seat's own new id (held by no other row) is written", async () => {
        const f = handedOver(runtime, resumeType, parent, true);
        try {
          f.db.exec("ALTER TABLE nodes DROP COLUMN continuity_outcome");
          expect(await f.post(runtime, own, SUCCESSOR_GEN)).toEqual({ status: 200, tokenPersisted: true });
          expect(must(f.rows().find((r) => r.id === f.successorId)).resume_token).toBe(own);
        } finally { f.db.close(); }
      });

      it("fork state unreadable: the id the seat's own row already holds is not \"held by another row\"", async () => {
        const f = handedOver(runtime, resumeType, parent, true);
        try {
          updateResumeToken(f.reg, f.successorId, resumeType, own, "hook");
          f.db.exec("ALTER TABLE nodes DROP COLUMN continuity_outcome");
          const spy = vi.spyOn(SqliteSessionRecords.prototype, "isTokenHeldByAnotherRow");
          await f.post(runtime, own, SUCCESSOR_GEN);
          expect(spy.mock.results).toEqual([{ type: "return", value: false }]);
          spy.mockRestore();
          expect(must(f.rows().find((r) => r.id === f.successorId)).resume_token).toBe(own);
        } finally { f.db.close(); }
      });

      it("the fork query failing: an id another row holds is still refused", async () => {
        const f = handedOver(runtime, resumeType, parent, true);
        const spy = vi.spyOn(SqliteSessionRecords.prototype, "continuityOutcomeOfSession").mockImplementation(() => { throw new Error("fork-state read failed"); });
        try {
          expect(await f.post(runtime, parent, SUCCESSOR_GEN)).toEqual({ status: 200, tokenPersisted: false });
          expect(must(f.rows().find((r) => r.id === f.successorId)).resume_token).toBeNull();
        } finally { spy.mockRestore(); f.db.close(); }
      });

      it("the fork query and the held-elsewhere read both failing: nothing is written (fail closed)", async () => {
        const f = handedOver(runtime, resumeType, parent, true);
        const fork = vi.spyOn(SqliteSessionRecords.prototype, "continuityOutcomeOfSession").mockImplementation(() => { throw new Error("fork-state read failed"); });
        const held = vi.spyOn(SqliteSessionRecords.prototype, "isTokenHeldByAnotherRow").mockImplementation(() => { throw new Error("sessions read failed"); });
        try {
          expect(await f.post(runtime, own, SUCCESSOR_GEN)).toEqual({ status: 200, tokenPersisted: false });
          expect(must(f.rows().find((r) => r.id === f.successorId)).resume_token).toBeNull();
        } finally { fork.mockRestore(); held.mockRestore(); f.db.close(); }
      });

      it("first-ever launch: on a node with no tenure yet, a hook naming its unregistered generation is written as today", async () => {
        const db: Database.Database = createFullTestDb();
        try {
          const repo = new RigRepository(new SqliteRigRepositoryRecords(db));
          const node = repo.addNode(repo.createRig("attr").id, mintLogicalId("dev.worker"), { runtime });
          const reg = new SessionRegistry(new SqliteSessionRecords(db));
          const row = db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('01FIRSTROW', ?, ?, 'running') RETURNING id").get(node.id, SEAT) as { id: string };
          const { app } = createTestApp(db, { activityHookToken: "tok" });
          const res = await app.request("/api/activity/hooks", {
            method: "POST",
            headers: { "content-type": "application/json", "x-openrig-activity-token": "tok" },
            body: JSON.stringify({ eventFamily: "session_identity", sessionName: SEAT, runtime, sessionId: own, generation: "44444444-4444-4444-8444-444444444444" }),
          });
          expect(((await res.json()) as { tokenPersisted?: unknown }).tokenPersisted).toBe(true);
          expect(reg.currentOccupantTenure(node.id)).toBeNull();
          expect((db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(row.id) as { resume_token: string | null }).resume_token).toBe(own);
        } finally { db.close(); }
      });
    });
  }
});

// U12c-4b: a hook that names the generation of a launch IN FLIGHT is held by the route's LaunchStanding view and written nowhere until the registration that consumes the launch applies it.
describe("a hook naming the launch in flight (the route's LaunchStanding view)", () => {
  it("is held, not written; the registration that consumes the launch then writes it", async () => {
    const f = handedOver("codex", "codex_id", "parent-id", false);
    try {
      const nodeId = (f.db.prepare("SELECT node_id AS n FROM sessions WHERE id = ?").get(f.successorId) as { n: string }).n as NodeId;
      const gen = must(f.launches.reserve(nodeId));
      expect(gen).toBeTruthy();
      expect(await f.post("codex", "held-id", gen)).toEqual({ status: 200, tokenPersisted: false });
      expect(must(f.rows().find((r) => r.id === f.successorId)).resume_token, "written nowhere yet").toBeNull();
      // The registration that consumes the launch mints the tenure for that generation and then applies the held identity onto its row.
      const registered = f.reg.registerSession(nodeId, mintSessionName(SEAT), "handover", gen);
      forceSessionStatus(f.reg, registered.id, "running");
      expect(f.launches.applyHeld(nodeId, registered.id, gen)).toBe(true);
      expect(must(f.rows().find((r) => r.id === registered.id)).resume_token, "the held identity lands at registration").toBe("held-id");
    } finally { f.db.close(); }
  });
});
