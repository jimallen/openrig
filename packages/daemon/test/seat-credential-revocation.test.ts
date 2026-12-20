// workspaces-43k2.4.7: which seat credential a revocation applies to, and what archiving a rig revokes, decided by one domain rule
// (domain/seat-identity/seat-credential-revocation.ts) that the SQLite stores only run. Over the real stores and migrations.
// - A credential is live only while its record carries neither a revocation time nor a reason. Any stored revoked_at, even one no
//   reading parses, is a revocation; so is a reason stored without a time (verify-sec R1 F1). A malformed value never makes it live.
// - A revocation applies to a live credential, and to one revoked for a respawn when the new reason is not a respawn (so a respawn's
//   give-back cannot undo an operator revocation or a rig archive). Nothing else is re-stamped.
// - A respawn's give-back restores only the records it revoked: those whose stored reason is exactly "respawn".
// - Archiving a rig applies the same rule, with reason "archived", to every seat of that rig and to no other seat.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatCredentialStore } from "../src/adapters/sqlite-seat-credentials.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SeatCredentials, type SeatCredentialSource } from "../src/domain/seat-identity/seat-credentials.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { NodeId } from "../src/domain/node-id.js";
import {
  decideRecordRevocation, decideRevocations, isLiveCredential, respawnGiveBackRestores, revocationApplies, rigArchiveRevocations, type StoredCredentialRevocation,
} from "../src/domain/seat-identity/seat-credential-revocation.js";
import { must } from "./helpers/must.js";

const open: Database.Database[] = [];
afterEach(() => { while (open.length) must(open.pop()).close(); });

function countingSource(): SeatCredentialSource {
  let n = 0;
  return { next: () => String(++n).padStart(43, "b") };
}

function world() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  open.push(db);
  const composed = composeRigRepository(db), rigRepo = composed.repository;
  const rig = rigRepo.createRig("rig-r").id;
  const other = rigRepo.createRig("rig-o").id;
  const a = rigRepo.addNode(rig, mintLogicalId("a")).id;
  const b = rigRepo.addNode(rig, mintLogicalId("b")).id;
  const elsewhere = rigRepo.addNode(other, mintLogicalId("e")).id;
  const records = new SqliteSessionRecords(db);
  const store = new SqliteSeatCredentialStore(db);
  const creds = new SeatCredentials({ store, source: countingSource(), records });
  const rigRecords = new SqliteRigRecords(db, composed);
  /** A seat with a registered launch credential, so it resolves to the seat while live. */
  const launched = (seat: NodeId, name: string) => {
    const minted = must(creds.mint(seat, `gen-${name}`, "launch"));
    records.registerSession(seat, mintSessionName(`${name}@rig-r`), { reservedGeneration: `gen-${name}` });
    return minted;
  };
  /** A stored record written as a damaged or older daemon may have left it. */
  const stored = (seat: NodeId, revokedAt: string | null, reason: string | null) => {
    const id = Number(db.prepare("INSERT INTO seat_credentials (node_id, generation, digest, launch_kind, revoked_at, revoke_reason) VALUES (?, 'gen-x', ?, 'launch', ?, ?)")
      .run(seat, `digest-${String(Math.random())}`, revokedAt, reason).lastInsertRowid);
    return id;
  };
  const row = (id: number) => db.prepare("SELECT revoked_at AS revokedAt, revoke_reason AS reason FROM seat_credentials WHERE id = ?").get(id) as { revokedAt: string | null; reason: string | null };
  return { db, rig, a, b, elsewhere, store, creds, rigRecords, launched, stored, row };
}

describe("revocation precedence (the domain rule, run by the SQLite store)", () => {
  it("a respawn revocation never re-stamps an operator revocation, so the give-back cannot undo it", () => {
    const w = world();
    const old = w.launched(w.a, "a");
    expect(w.creds.revoke(w.a, "operator")).toBe(1);
    const prepared = w.creds.respawnIssuer().issue(w.a);
    expect(prepared.ok).toBe(true);
    if (prepared.ok) prepared.giveBack();
    expect(w.creds.resolve(old.credential.reveal())).toEqual({ kind: "revoked" });
  });

  it("an operator revocation re-stamps a respawn revocation and counts it; a second operator revocation changes nothing", () => {
    const w = world();
    const id = w.stored(w.a, "2026-01-01T00:00:00.000Z", "respawn");
    expect(w.store.revokeSeat(w.a, "operator")).toBe(1);
    expect(w.row(id).reason).toBe("operator");
    expect(w.store.revokeSeat(w.a, "operator")).toBe(0);
  });

  it("a respawn revocation leaves a respawn revocation as it was", () => {
    const w = world();
    const id = w.stored(w.a, "2026-01-01T00:00:00.000Z", "respawn");
    expect(w.store.revokeSeat(w.a, "respawn")).toBe(0);
    expect(w.row(id)).toEqual({ revokedAt: "2026-01-01T00:00:00.000Z", reason: "respawn" });
  });

  it("revokes only the named seat's credentials", () => {
    const w = world();
    const mine = w.stored(w.a, null, null);
    const theirs = w.stored(w.b, null, null);
    expect(w.store.revokeSeat(w.a, "operator")).toBe(1);
    expect(w.row(mine).reason).toBe("operator");
    expect(w.row(theirs)).toEqual({ revokedAt: null, reason: null });
  });
});

// workspaces-y6h49: a handover that fails after its successor started revokes that one record, under handover_unwound, and no other.
describe("revoking one named record (a handover unwind)", () => {
  it("revokes only the named record: the same seat's other credential and another seat's stay live", () => {
    const w = world();
    const successor = w.stored(w.a, null, null);
    const predecessor = w.stored(w.a, null, null);
    const theirs = w.stored(w.b, null, null);
    expect(w.store.revokeRecord(successor, "handover_unwound")).toBe(1);
    expect(w.row(successor).reason).toBe("handover_unwound");
    expect(w.row(successor).revokedAt).not.toBeNull();
    expect(w.row(predecessor)).toEqual({ revokedAt: null, reason: null });
    expect(w.row(theirs)).toEqual({ revokedAt: null, reason: null });
  });

  it("re-records a respawn revocation, leaves an operator one and an earlier unwind alone, and a missing id revokes nothing", () => {
    const w = world();
    const respawned = w.stored(w.a, "2026-01-01T00:00:00.000Z", "respawn");
    const operator = w.stored(w.a, "2026-01-01T00:00:00.000Z", "operator");
    expect(w.store.revokeRecord(respawned, "handover_unwound")).toBe(1);
    expect(w.row(respawned).reason).toBe("handover_unwound");
    expect(w.store.revokeRecord(respawned, "handover_unwound")).toBe(0);
    expect(w.store.revokeRecord(operator, "handover_unwound")).toBe(0);
    expect(w.row(operator)).toEqual({ revokedAt: "2026-01-01T00:00:00.000Z", reason: "operator" });
    expect(w.store.revokeRecord(operator + 1000, "handover_unwound")).toBe(0);
  });

  it("unwindHandover gives back a credential whose successor never started, and revokes one whose successor did", () => {
    const w = world();
    const unstarted = must(w.creds.mint(w.a, "gen-u", "launch"));
    const started = must(w.creds.mint(w.a, "gen-s", "launch"));
    w.creds.unwindHandover(unstarted, false);
    w.creds.unwindHandover(started, true);
    expect(w.creds.resolve(unstarted.credential.reveal())).toEqual({ kind: "unknown" });
    expect(w.creds.resolve(started.credential.reveal())).toEqual({ kind: "revoked" });
    w.creds.unwindHandover(null, true);
  });

  it("a minted credential revoked by revokeUnwound resolves as revoked, and a respawn give-back never brings it back", () => {
    const w = world();
    const predecessor = w.launched(w.a, "a");
    const successor = must(w.creds.mint(w.a, "gen-next", "launch"));
    expect(w.creds.revokeUnwound(successor)).toBe(1);
    expect(w.creds.resolve(successor.credential.reveal())).toEqual({ kind: "revoked" });
    expect(w.creds.revokeUnwound(null)).toBe(0);
    const prepared = w.creds.respawnIssuer().issue(w.a);
    if (prepared.ok) prepared.giveBack();
    expect(w.creds.resolve(successor.credential.reveal())).toEqual({ kind: "revoked" });
    expect(w.creds.resolve(predecessor.credential.reveal())).toMatchObject({ kind: "seat", seat: w.a });
  });
});

describe("a stored value the rule cannot read never leaves a credential live", () => {
  it.each([
    ["an empty revocation time", ""],
    ["a revocation time no reading parses", "yesterday"],
  ])("a record with %s and no reason reads as revoked, is not live, and no give-back restores it", (_label, revokedAt) => {
    const w = world();
    const id = w.stored(w.a, revokedAt, null);
    expect(w.store.liveIds(w.a)).toEqual([]);
    expect(w.store.hasLive(w.a, "gen-x")).toBe(false);
    w.store.restoreRespawnRevocations([id]);
    expect(w.row(id)).toEqual({ revokedAt, reason: null });
  });

  it.each([["Respawn"], [" respawn"], ["respawn "], ["bogus"], [""]])("a revocation whose stored reason is %j is never restored by a give-back", (reason) => {
    const w = world();
    const id = w.stored(w.a, "2026-01-01T00:00:00.000Z", reason);
    w.store.restoreRespawnRevocations([id]);
    expect(w.row(id)).toEqual({ revokedAt: "2026-01-01T00:00:00.000Z", reason });
    expect(w.store.liveIds(w.a)).toEqual([]);
  });

  // verify-sec R1 F1: a reason with no time is a malformed pair. It records a revocation, so it never acts as the seat.
  it.each([["operator"], ["archived"], ["respawn"], ["bogus"], [""]])(
    "a launched seat whose record carries reason %j but no revocation time is revoked: lookup, liveIds, hasLive and resolve agree", (reason) => {
      const w = world();
      const minted = w.launched(w.a, "a");
      expect(w.creds.resolve(minted.credential.reveal())).toMatchObject({ kind: "seat" });
      w.db.prepare("UPDATE seat_credentials SET revoke_reason = ? WHERE id = ?").run(reason, minted.id);
      expect(w.row(minted.id)).toEqual({ revokedAt: null, reason });
      expect(w.store.lookup(minted.credential)).toMatchObject({ id: minted.id, revoked: true });
      expect(w.store.liveIds(w.a)).toEqual([]);
      expect(w.store.hasLive(w.a, "gen-a")).toBe(false);
      expect(w.creds.resolve(minted.credential.reveal())).toEqual({ kind: "revoked" });
    });

  it("a record with a reason but no time is revoked under that reason: a respawn leaves an operator one alone, an operator re-records a respawn one", () => {
    const w = world();
    const operator = w.stored(w.a, null, "operator");
    const respawn = w.stored(w.a, null, "respawn");
    expect(w.store.liveIds(w.a)).toEqual([]);
    expect(w.store.revokeSeat(w.a, "respawn")).toBe(0);
    expect(w.row(operator)).toEqual({ revokedAt: null, reason: "operator" });
    expect(w.store.revokeSeat(w.a, "operator")).toBe(1);
    expect(w.row(respawn)).toMatchObject({ reason: "operator" });
    expect(w.row(respawn).revokedAt).not.toBeNull();
    expect(w.row(operator)).toEqual({ revokedAt: null, reason: "operator" });
  });

  it("a give-back never restores a respawn reason that carries no revocation time", () => {
    const w = world();
    const id = w.stored(w.a, null, "respawn");
    w.store.restoreRespawnRevocations([id]);
    expect(w.row(id)).toEqual({ revokedAt: null, reason: "respawn" });
    expect(w.store.liveIds(w.a)).toEqual([]);
  });

  it("the give-back restores only ids it is given, and only respawn revocations among them", () => {
    const w = world();
    const given = w.stored(w.a, null, null);
    const notGiven = w.stored(w.a, null, null);
    expect(w.store.revokeSeat(w.a, "respawn")).toBe(2);
    w.store.restoreRespawnRevocations([given]);
    expect(w.store.liveIds(w.a)).toEqual([given]);
    expect(w.row(notGiven).reason).toBe("respawn");
  });
});

describe("archiving a rig revokes its seats' credentials by the same rule", () => {
  it("revokes every live credential of the rig's seats, re-stamps respawn revocations, and touches no other rig", () => {
    const w = world();
    const liveA = w.stored(w.a, null, null);
    const respawnB = w.stored(w.b, "2026-01-01T00:00:00.000Z", "respawn");
    const operatorB = w.stored(w.b, "2026-01-01T00:00:00.000Z", "operator");
    const damagedA = w.stored(w.a, "", "bogus");
    const elsewhere = w.stored(w.elsewhere, null, null);

    expect(w.rigRecords.archiveRig(w.rig).changed).toBe(true);

    expect(w.row(liveA).reason).toBe("archived");
    expect(w.row(respawnB).reason).toBe("archived");
    expect(w.row(operatorB)).toEqual({ revokedAt: "2026-01-01T00:00:00.000Z", reason: "operator" });
    expect(w.row(damagedA)).toEqual({ revokedAt: "", reason: "bogus" });
    expect(w.row(elsewhere)).toEqual({ revokedAt: null, reason: null });
  });

  it("a rig already archived revokes nothing more", () => {
    const w = world();
    expect(w.rigRecords.archiveRig(w.rig).changed).toBe(true);
    const later = w.stored(w.a, null, null);
    expect(w.rigRecords.archiveRig(w.rig).changed).toBe(false);
    expect(w.row(later)).toEqual({ revokedAt: null, reason: null });
  });

  it("a launched seat's credential resolves as revoked once its rig is archived", () => {
    const w = world();
    const minted = w.launched(w.a, "a");
    w.rigRecords.archiveRig(w.rig);
    expect(w.creds.resolve(minted.credential.reveal())).toEqual({ kind: "revoked" });
  });
});

describe("the domain rule alone", () => {
  const T = "2026-01-01T00:00:00.000Z";
  it.each([
    // [revokedAt, reason, by, applies]
    [null, null, "respawn", true], [null, null, "operator", true], [null, null, "archived", true],
    [null, "operator", "respawn", false], [null, "bogus", "archived", false], [null, "", "operator", false],
    [null, "respawn", "operator", true], [null, "respawn", "respawn", false],
    [T, "respawn", "respawn", false], [T, "respawn", "operator", true], [T, "respawn", "archived", true],
    [T, "operator", "archived", false], [T, "archived", "operator", false], [T, "operator", "respawn", false],
    ["", "respawn", "archived", true], ["", "bogus", "operator", false], ["yesterday", null, "operator", false],
    [T, "Respawn", "operator", false], [T, " respawn", "archived", false],
    // workspaces-y6h49: a handover unwind is a non-respawn reason; an unwound record is never re-stamped, and re-stamps only a respawn one.
    [null, null, "handover_unwound", true], [T, "respawn", "handover_unwound", true], [null, "respawn", "handover_unwound", true],
    [T, "operator", "handover_unwound", false], [T, "handover_unwound", "operator", false], [T, "handover_unwound", "archived", false],
    [T, "handover_unwound", "respawn", false], [T, "handover_unwound", "handover_unwound", false],
  ] as const)("revokedAt %j reason %j revoked for %s: applies %s", (revokedAt, reason, by, applies) => {
    expect(revocationApplies({ revokedAt, reason }, by)).toBe(applies);
  });

  it.each([
    [null, null, true], ["", null, false], ["yesterday", null, false], [T, null, false],
    [null, "operator", false], [null, "respawn", false], [null, "archived", false], [null, "bogus", false], [null, "", false],
    [null, "handover_unwound", false], [T, "handover_unwound", false],
  ] as const)("revokedAt %j reason %j is live: %s", (revokedAt, reason, live) => {
    expect(isLiveCredential({ revokedAt, reason })).toBe(live);
  });

  it.each([["respawn", true], ["handover_unwound", false], ["Respawn", false], ["respawn ", false], ["operator", false], ["archived", false], ["", false], [null, false]] as const)(
    "reason %j is restored by a give-back: %s", (reason, restores) => {
      expect(respawnGiveBackRestores({ revokedAt: T, reason })).toBe(restores);
    });

  it.each([[null, false], ["", true], ["yesterday", true], [T, true]] as const)("a respawn reason with revokedAt %j is restored by a give-back: %s", (revokedAt, restores) => {
    expect(respawnGiveBackRestores({ revokedAt, reason: "respawn" })).toBe(restores);
  });

  // workspaces-43k2.21: the rule returns what it decides; the stores apply exactly that.
  const records: StoredCredentialRevocation[] = [
    { id: 7, revokedAt: null, reason: null }, { id: 3, revokedAt: T, reason: "respawn" }, { id: 9, revokedAt: T, reason: "operator" },
    { id: 4, revokedAt: "", reason: "bogus" }, { id: 5, revokedAt: null, reason: null },
  ];

  it("decideRevocations names exactly the records the rule applies to, in the order given, under the reason revoked for", () => {
    expect(decideRevocations(records, "archived")).toEqual({ reason: "archived", ids: [7, 3, 5] });
    expect(decideRevocations(records, "respawn")).toEqual({ reason: "respawn", ids: [7, 5] });
    expect(decideRevocations([], "operator")).toEqual({ reason: "operator", ids: [] });
  });

  it("decideRecordRevocation judges the one record alone: live or respawn-revoked is named, anything else or no record names nothing", () => {
    expect(decideRecordRevocation({ id: 7, revokedAt: null, reason: null }, "handover_unwound")).toEqual({ reason: "handover_unwound", ids: [7] });
    expect(decideRecordRevocation({ id: 3, revokedAt: T, reason: "respawn" }, "handover_unwound")).toEqual({ reason: "handover_unwound", ids: [3] });
    expect(decideRecordRevocation({ id: 9, revokedAt: T, reason: "operator" }, "handover_unwound")).toEqual({ reason: "handover_unwound", ids: [] });
    expect(decideRecordRevocation(null, "handover_unwound")).toEqual({ reason: "handover_unwound", ids: [] });
  });

  it("a rig archive that changed the record revokes as archived what the rule applies to", () => {
    expect(rigArchiveRevocations(true, () => records)).toEqual({ reason: "archived", ids: [7, 3, 5] });
  });

  it("a rig archive that changed nothing revokes nothing and never reads the records", () => {
    let reads = 0;
    expect(rigArchiveRevocations(false, () => { reads += 1; return records; })).toEqual({ reason: "archived", ids: [] });
    expect(reads).toBe(0);
  });
});
