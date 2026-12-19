// workspaces-pocg.9 U12c, slice 1: the Session aggregate's port (domain/session-records.ts) and its SQLite adapter. ownerOtherThan is the question session-owner.ts answered (the OF-68 F9 rows
// moved here from session-owner.test.ts); the four writes are plain statements an adapter composes inside its own transaction (U12d's seat detachment).
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { sqliteConnectionOf } from "../src/adapters/sqlite-connection-identity.js";
import { SessionRecordsUnavailableError, UNAVAILABLE_SESSION_RECORDS } from "../src/domain/session-records.js";
import { findSessionOwnerOtherThan } from "../src/domain/session-ownership.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { NodeId } from "../src/domain/node-id.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
describe("SessionRecords", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let registry: SessionRegistry;
  let records: SqliteSessionRecords;
  beforeEach(() => { db = createFullTestDb(); rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)); registry = new SessionRegistry(new SqliteSessionRecords(db)); records = new SqliteSessionRecords(db); });
  afterEach(() => db.close());

  const seatIn = (rigName: string, logical = "seat"): NodeId => rigRepo.addNode(rigRepo.createRig(rigName).id, mintLogicalId(logical)).id;
  const statusOf = (id: string): string => (db.prepare("SELECT status FROM sessions WHERE id = ?").get(id) as { status: string }).status;
  const bindingCount = (node: NodeId): number => (db.prepare("SELECT COUNT(*) AS n FROM bindings WHERE node_id = ?").get(node) as { n: number }).n;

  describe("ownerOtherThan", () => {
    function holder(status: string, origin: "claimed" | "launched", archived = false) {
      const rig = rigRepo.createRig(`holder-${status}-${origin}-${String(archived)}`);
      const node = rigRepo.addNode(rig.id, mintLogicalId("human"));
      const row = registry.registerSession(node.id, mintSessionName("dev-shared@team"));
      db.prepare("UPDATE sessions SET status = ?, origin = ? WHERE id = ?").run(status, origin, row.id);
      if (archived) db.prepare("UPDATE rigs SET archived_at = ? WHERE id = ?").run("2026-01-01T00:00:00Z", rig.id);
      return node.id;
    }
    const asker = (): NodeId => seatIn("asker");

    it.each([
      ["a released (detached claimed) session owns its name", "detached", "claimed", false, true],
      ["a running session owns its name (control)", "running", "launched", false, true],
      ["a detached session OpenRig launched is a lost session and owns nothing", "detached", "launched", false, false],
      ["an exited claimed row owns nothing", "exited", "claimed", false, false],
      ["a released session in an archived rig owns nothing when archived rigs are ignored", "detached", "claimed", true, false],
    ] as const)("%s", (_name, status, origin, archived, owned) => {
      const holderNode = holder(status, origin, archived);
      const owner = findSessionOwnerOtherThan(records, "dev-shared@team", asker(), { ignoreArchived: true, countReleased: true });
      expect(owner?.nodeId ?? null).toBe(owned ? holderNode : null);
    });

    it("without countReleased (seat handover's question, 'is it managed?') a released session owns nothing", () => {
      holder("detached", "claimed");
      expect(findSessionOwnerOtherThan(records, "dev-shared@team", asker(), { ignoreArchived: true })).toBeNull();
      expect(findSessionOwnerOtherThan(records, "dev-shared@team", asker(), { ignoreArchived: false })).toBeNull();
    });

    it("a seat whose BINDING names the session owns it, with its rig's name and id and its own logical id", () => {
      const rig = rigRepo.createRig("bound-rig");
      const bound = rigRepo.addNode(rig.id, mintLogicalId("bound"));
      seedSeatBinding(registry, bound.id, { tmuxSession: "bound@rig", attachmentType: "tmux" });
      const owner = findSessionOwnerOtherThan(records, "bound@rig", asker());
      expect(owner).toEqual({ nodeId: bound.id, logicalId: "bound", rigName: "bound-rig", rigId: rig.id });
    });

    it("the asking seat never owns the name against itself, and excludeNodeIds skips further seats before the first match is taken", () => {
      const rig = rigRepo.createRig("pair");
      const a = rigRepo.addNode(rig.id, mintLogicalId("a"));
      const b = rigRepo.addNode(rig.id, mintLogicalId("b"));
      seedSeatBinding(registry, a.id, { tmuxSession: "shared@x", attachmentType: "tmux" });
      expect(findSessionOwnerOtherThan(records, "shared@x", a.id)).toBeNull();
      expect(findSessionOwnerOtherThan(records, "shared@x", b.id)?.nodeId).toBe(a.id);
      expect(findSessionOwnerOtherThan(records, "shared@x", b.id, { excludeNodeIds: [a.id] })).toBeNull();
    });

    it("a binding in an archived rig owns nothing when archived rigs are ignored, and does when they are not", () => {
      const rig = rigRepo.createRig("archived-bound");
      const bound = rigRepo.addNode(rig.id, mintLogicalId("bound"));
      seedSeatBinding(registry, bound.id, { tmuxSession: "arch@rig", attachmentType: "tmux" });
      db.prepare("UPDATE rigs SET archived_at = ? WHERE id = ?").run("2026-01-01T00:00:00Z", rig.id);
      expect(findSessionOwnerOtherThan(records, "arch@rig", asker(), { ignoreArchived: true })).toBeNull();
      expect(findSessionOwnerOtherThan(records, "arch@rig", asker(), { ignoreArchived: false })?.nodeId).toBe(bound.id);
    });
  });

  describe("the writes", () => {
    function seatWithSession() {
      const node = seatIn("w-rig", "w");
      const row = registry.registerSession(node, mintSessionName("w@w-rig"));
      seedSeatBinding(registry, node, { tmuxSession: "w@w-rig", attachmentType: "tmux" });
      return { node, sessionId: row.id };
    }

    it("markDetached and markSuperseded move the status by the status table and return its result", () => {
      const { sessionId } = seatWithSession();
      expect(records.markDetached(sessionId)).toEqual({ ok: true });
      expect(statusOf(sessionId)).toBe("detached");
      const second = seatWithSession();
      expect(records.markSuperseded(second.sessionId)).toEqual({ ok: true });
      expect(statusOf(second.sessionId)).toBe("superseded");
    });

    it("a refused move writes nothing and is returned, not thrown", () => {
      const { sessionId } = seatWithSession();
      expect(records.markSuperseded(sessionId)).toEqual({ ok: true });
      const refused = records.markDetached("no-such-session");
      expect(refused.ok).toBe(false);
      expect(statusOf(sessionId)).toBe("superseded");
    });

    it("supersedeLiveSessions supersedes every live row of the seat and returns their ids in id order; another seat's rows stay", () => {
      const seat = seatIn("s-rig", "s");
      const first = registry.registerSession(seat, mintSessionName("s1@s-rig"));
      const second = registry.registerSession(seat, mintSessionName("s2@s-rig"));
      const other = seatWithSession();
      const ids = records.supersedeLiveSessions(seat);
      expect(ids).toEqual([first.id, second.id].sort());
      expect(statusOf(first.id)).toBe("superseded");
      expect(statusOf(second.id)).toBe("superseded");
      expect(statusOf(other.sessionId)).not.toBe("superseded");
    });

    it("clearBinding removes the seat's binding only", () => {
      const a = seatWithSession();
      const b = seatWithSession();
      records.clearBinding(a.node);
      expect(bindingCount(a.node)).toBe(0);
      expect(bindingCount(b.node)).toBe(1);
    });

    // Composition: each write is a plain statement, so an adapter that owns a cross-aggregate operation runs it inside its own transaction and a failure after the write takes it back.
    it.each([
      ["markDetached", (r: SqliteSessionRecords, s: { node: NodeId; sessionId: string }) => r.markDetached(s.sessionId), (s: { node: NodeId; sessionId: string }) => statusOf(s.sessionId), "unknown"],
      ["markSuperseded", (r: SqliteSessionRecords, s: { node: NodeId; sessionId: string }) => r.markSuperseded(s.sessionId), (s: { node: NodeId; sessionId: string }) => statusOf(s.sessionId), "unknown"],
      ["supersedeLiveSessions", (r: SqliteSessionRecords, s: { node: NodeId; sessionId: string }) => r.supersedeLiveSessions(s.node), (s: { node: NodeId; sessionId: string }) => statusOf(s.sessionId), "unknown"],
      ["clearBinding", (r: SqliteSessionRecords, s: { node: NodeId; sessionId: string }) => { r.clearBinding(s.node); }, (s: { node: NodeId; sessionId: string }) => String(bindingCount(s.node)), "1"],
    ] as const)("%s composes inside the caller's transaction: a throw after it takes the write back", (_name, write, observe, before) => {
      const seat = seatWithSession();
      expect(observe(seat)).toBe(before);
      expect(() => db.transaction(() => { write(records, seat); throw new Error("a later write in the same operation failed"); })()).toThrow("a later write");
      expect(observe(seat)).toBe(before);
    });

    it("the four writes in one outer transaction commit together", () => {
      const seat = seatWithSession();
      db.transaction(() => { records.markDetached(seat.sessionId); records.clearBinding(seat.node); })();
      expect(statusOf(seat.sessionId)).toBe("detached");
      expect(bindingCount(seat.node)).toBe(0);
    });

    it("none of them leaves a transaction open of its own", () => {
      const seat = seatWithSession();
      records.markDetached(seat.sessionId); records.clearBinding(seat.node); records.supersedeLiveSessions(seat.node);
      expect(db.inTransaction).toBe(false);
    });
  });

  describe("the connection guard (adapter-edge identity)", () => {
    it("the adapter shares its own handle and no other", () => {
      expect(sqliteConnectionOf(records).sharesConnectionWith(db)).toBe(true);
      const other = createFullTestDb();
      try { expect(sqliteConnectionOf(records).sharesConnectionWith(other)).toBe(false); } finally { other.close(); }
    });

    it("the registry exposes its session records for adapter-edge connection identity", () => {
      const other = createFullTestDb();
      try {
        const reg = new SessionRegistry(new SqliteSessionRecords(db));
        expect(sqliteConnectionOf(reg.sessionRecords).sharesConnectionWith(db)).toBe(true);
        expect(sqliteConnectionOf(reg.sessionRecords).sharesConnectionWith(other)).toBe(false);
        expect(sqliteConnectionOf(reg.sessionRecords).isConnectionSharedBy(sqliteConnectionOf(new SqliteSessionRecords(db)))).toBe(true);
        expect(sqliteConnectionOf(reg.sessionRecords).isConnectionSharedBy(sqliteConnectionOf(new SqliteSessionRecords(other)))).toBe(false);
      } finally { other.close(); }
    });
  });

  describe("UNAVAILABLE_SESSION_RECORDS", () => {
    it.each([
      ["bindingsAndSessionsForName", () => UNAVAILABLE_SESSION_RECORDS.bindingsAndSessionsForName("x@y")],
      ["markDetached", () => UNAVAILABLE_SESSION_RECORDS.markDetached("s")],
      ["markSuperseded", () => UNAVAILABLE_SESSION_RECORDS.markSuperseded("s")],
    ])("%s throws the unavailable error instead of answering 'no owner' or 'done'", (name, call) => {
      expect(call).toThrow(SessionRecordsUnavailableError);
      expect(call).toThrow(name);
    });
  });
});
