import { composeRigRepository } from "../src/adapters/compose-rig-repository.js";
// workspaces-8en0: the seat-credential rules (domain/seat-identity/seat-credentials.ts) over the real SQLite store (migration 137) and the real
// session records, so a credential's tenure is the one registerSession wrote. One row per invariant in the domain file's header.
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatCredentialStore, applyRevocations, rigCredentialRecords } from "../src/adapters/sqlite-seat-credentials.js";
import { SqliteRigRecords } from "../src/adapters/sqlite-rig-records.js";
import { SeatCredentials, type SeatCredentialSource } from "../src/domain/seat-identity/seat-credentials.js";
import { SeatCredential, SEAT_CREDENTIAL_PREFIX } from "../src/domain/seat-identity/seat-credential.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import type { NodeId } from "../src/domain/node-id.js";
import { must } from "./helpers/must.js";

const open: Database.Database[] = [];
afterEach(() => { while (open.length) must(open.pop()).close(); });

it("upgrades a database with the far-binding migration to seat credentials without replaying either", () => {
  const db = createDb(); open.push(db);
  migrate(db, ALL_MIGRATIONS.filter((migration) => migration.name !== "137_seat_credentials.sql"));
  expect(db.prepare("SELECT name FROM schema_migrations WHERE name = ?").get("136_outbox_far_binding.sql")).toBeDefined();
  migrate(db, ALL_MIGRATIONS);
  migrate(db, ALL_MIGRATIONS);
  expect(db.prepare("SELECT name FROM schema_migrations WHERE name IN (?, ?) ORDER BY name").all("136_outbox_far_binding.sql", "137_seat_credentials.sql"))
    .toEqual([{ name: "136_outbox_far_binding.sql" }, { name: "137_seat_credentials.sql" }]);
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'seat_credentials'").get()).toEqual({ name: "seat_credentials" });
  expect((db.prepare("PRAGMA table_info(outbox_entries)").all() as { name: string }[]).map((column) => column.name)).toContain("far_binding_mode");
});

/** A counting source: each value is distinct, well formed and predictable. */
function countingSource(): SeatCredentialSource {
  let n = 0;
  return { next: () => String(++n).padStart(43, "a") };
}

function world() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  open.push(db);
  const composedRigRepo = composeRigRepository(db), rigRepo = composedRigRepo.repository;
  const rig = rigRepo.createRig("rig-c").id;
  const a = rigRepo.addNode(rig, mintLogicalId("a")).id;
  const b = rigRepo.addNode(rig, mintLogicalId("b")).id;
  const records = new SqliteSessionRecords(db);
  const store = new SqliteSeatCredentialStore(db);
  const creds = new SeatCredentials({ store, source: countingSource(), records });
  /** Register a launch of `seat` under `generation` through the real registration, which makes that generation the seat's current tenure. */
  const register = (seat: NodeId, name: string, generation: string) => records.registerSession(seat, mintSessionName(name), { reservedGeneration: generation });
  return { db, a, b, rig, records, store, creds, register, rigRepo, composedRigRepo };
}

describe("the seat credential value", () => {
  it("prints redacted, carries the prefix, and parses only its own shape", () => {
    const c = SeatCredential.fromRandom("x".repeat(43));
    expect(c.reveal()).toBe(`${SEAT_CREDENTIAL_PREFIX}${"x".repeat(43)}`);
    expect(String(c)).toBe("orseat1_…redacted");
    expect(JSON.stringify({ c })).toBe('{"c":"orseat1_…redacted"}');
    expect(SeatCredential.parse(c.reveal())?.reveal()).toBe(c.reveal());
    for (const bad of ["orseat1_short", `orseat2_${"x".repeat(43)}`, `orseat1_${"x".repeat(42)}!`, "worker@rig", ""]) expect(SeatCredential.parse(bad)).toBeNull();
    expect(() => SeatCredential.fromRandom("tooshort")).toThrow(/malformed/);
  });
});

it("does not abandon a different credential when a stored id is unsafe", () => {
  const w = world();
  const target = SeatCredential.fromRandom("x".repeat(43));
  const digest = createHash("sha256").update(target.reveal()).digest("hex");
  const insert = w.db.prepare("INSERT INTO seat_credentials (id, node_id, generation, digest, launch_kind) VALUES (?, ?, ?, ?, 'launch')");
  insert.run(9_007_199_254_740_992n, w.a, "protected", "fixture-protected");
  insert.run(9_007_199_254_740_993n, w.a, "target", digest);
  const before = w.db.prepare("SELECT CAST(id AS TEXT) AS id FROM seat_credentials ORDER BY id").all();
  let refusal: unknown = null;
  try { const found = w.store.lookup(target); if (found) w.store.abandon(found.id); } catch (error) { refusal = error; }
  expect(w.db.prepare("SELECT CAST(id AS TEXT) AS id FROM seat_credentials ORDER BY id").all()).toEqual(before);
  expect(refusal).toMatchObject({ code: "stored_numeric_unavailable" });
  expect(w.creds.resolve(target.reveal())).toEqual({ kind: "unknown", reason: "stored_numeric_unavailable" });
});

it("refuses credential-id batches before revoking or restoring any row", () => {
  const w = world();
  const minted = w.creds.mint(w.a, "gen-1", "launch");
  if (!minted) throw new Error("credential fixture was not minted");
  const unsafe = Number.MAX_SAFE_INTEGER + 1;
  expect(() => applyRevocations(w.db, { reason: "operator", ids: [minted.id, unsafe] }))
    .toThrow("stored_numeric_unavailable: seat_credentials.id");
  expect(w.store.lookup(minted.credential)).toMatchObject({ revoked: false });
  w.db.prepare("UPDATE seat_credentials SET revoked_at = '2020-01-01', revoke_reason = 'respawn' WHERE id = ?").run(minted.id);
  expect(() => { w.store.restoreRespawnRevocations([minted.id, unsafe]); }).toThrow("stored_numeric_unavailable: seat_credentials.id");
  expect(w.store.lookup(minted.credential)).toMatchObject({ revoked: true });
});

it("does not return an unsafe credential id to rig-wide revocation", () => {
  const w = world();
  w.db.prepare("INSERT INTO seat_credentials (id, node_id, generation, digest, launch_kind) VALUES (?, ?, 'unsafe', 'fixture-rig-unsafe', 'launch')")
    .run(9_007_199_254_740_993n, w.a);
  expect(() => rigCredentialRecords(w.db, w.rig)).toThrow("stored_numeric_unavailable: seat_credentials.id");
});

it("rolls back a newly minted credential if its generated id is unsafe", () => {
  const w = world();
  w.db.prepare("INSERT INTO seat_credentials (id, node_id, generation, digest, launch_kind) VALUES (?, ?, 'seed', 'fixture-seed', 'launch')")
    .run(9_007_199_254_740_991n, w.a);
  expect(() => w.store.record({ seat: w.a, generation: "new", kind: "launch", credential: SeatCredential.fromRandom("y".repeat(43)) }))
    .toThrow("stored_numeric_unavailable: seat_credentials.id");
  expect(w.db.prepare("SELECT CAST(id AS TEXT) AS id FROM seat_credentials").all()).toEqual([{ id: "9007199254740991" }]);
});

it("does not prune credentials when an unsafe stored id is present", () => {
  const w = world();
  const insert = w.db.prepare("INSERT INTO seat_credentials (id, node_id, generation, digest, launch_kind, revoked_at) VALUES (?, ?, ?, ?, 'launch', '2020-01-01T00:00:00.000Z')");
  insert.run(1, w.a, "old", "fixture-old");
  insert.run(9_007_199_254_740_993n, w.a, "unsafe", "fixture-unsafe");
  expect(() => w.store.pruneExpiredRevocations()).toThrow("stored_numeric_unavailable: seat_credentials.id");
  expect(w.db.prepare("SELECT CAST(id AS TEXT) AS id FROM seat_credentials ORDER BY id").all())
    .toEqual([{ id: "1" }, { id: "9007199254740993" }]);
});

it("reports an unsafe respawn id, revokes the predecessor and leaves other credentials untouched", () => {
  const w = world();
  const predecessor = w.creds.mint(w.a, "gen-1", "launch");
  if (!predecessor) throw new Error("predecessor fixture was not minted");
  w.register(w.a, "a@rig-c", "gen-1");
  w.db.prepare("INSERT INTO seat_credentials (id, node_id, generation, digest, launch_kind) VALUES (?, ?, 'other', 'fixture-other', 'launch')")
    .run(9_007_199_254_740_991n, w.b);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => { return; });
  try {
    const result = w.creds.respawnIssuer().issue(w.a);
    expect(result).toMatchObject({ ok: true, value: null });
    expect(w.store.lookup(predecessor.credential)).toMatchObject({ revoked: true });
    expect(w.db.prepare("SELECT CAST(id AS TEXT) AS id, revoked_at AS revokedAt FROM seat_credentials WHERE node_id = ?").all(w.b))
      .toEqual([{ id: "9007199254740991", revokedAt: null }]);
    expect(w.db.prepare("SELECT COUNT(*) AS n FROM seat_credentials").get()).toEqual({ n: 2 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("unsafe credential id, refused"));
  } finally { warn.mockRestore(); }
});

describe("workspaces-8en0: a credential acts for its seat only while it is that seat's current launch", () => {
  it("does not fail a launch when the credential source fails", () => {
    const w = world();
    const creds = new SeatCredentials({ store: w.store, records: w.records, source: { next: () => { throw new Error("random unavailable"); } }, enforcementEnabled: true });
    expect(creds.mint(w.a, "gen-1", "launch")).toBeNull();
    expect(creds.missingWarning()).toContain("without a credential");
  });

  it.each(["random source", "tenure lookup"])("keeps revocation when %s fails during issuance", (failure) => {
    const w = world();
    const old = must(w.creds.mint(w.a, "gen-1", "launch"));
    w.register(w.a, "a@rig-c", "gen-1");
    const creds = new SeatCredentials({ store: w.store, records: failure === "tenure lookup" ? {
      currentTenureOf: () => { throw new Error("tenure unavailable"); },
      latestSessionOf: w.records.latestSessionOf.bind(w.records),
    } : w.records, source: { next: () => { throw new Error("random unavailable"); } }, enforcementEnabled: true });
    expect(creds.respawnIssuer().issue(w.a)).toMatchObject({ ok: true, value: null });
    expect(w.creds.resolve(old.credential.reveal())).toEqual({ kind: "revoked" });
    expect(creds.missingWarning()).toContain("without a credential");
  });

  it("when issuance fails after revocation, permits a credential-less respawn and revokes the predecessor", () => {
    const w = world();
    const old = must(w.creds.mint(w.a, "gen-1", "launch"));
    w.register(w.a, "a@rig-c", "gen-1");
    vi.spyOn(w.store, "record").mockImplementation(() => { throw new Error("issuance failed"); });
    expect(w.creds.respawnIssuer().issue(w.a)).toMatchObject({ ok: true, value: null });
    expect(w.creds.resolve(old.credential.reveal())).toEqual({ kind: "revoked" });
  });

  it("when revocation cannot be recorded, refuses the respawn and preserves the predecessor", () => {
    const w = world();
    const old = must(w.creds.mint(w.a, "gen-1", "launch"));
    w.register(w.a, "a@rig-c", "gen-1");
    vi.spyOn(w.store, "revokeSeat").mockImplementation(() => { throw new Error("store unwritable"); });
    expect(w.creds.respawnIssuer().issue(w.a)).toMatchObject({ ok: false, code: "seat_credential_revoke_failed" });
    expect(w.creds.resolve(old.credential.reveal())).toMatchObject({ kind: "seat", seat: w.a });
    expect(w.creds.failedRespawnRevocations()).toEqual([w.a]);
  });

  it("restores the predecessor if a prepared respawn does not happen", () => {
    const w = world();
    const old = must(w.creds.mint(w.a, "gen-1", "launch"));
    w.register(w.a, "a@rig-c", "gen-1");
    const prepared = w.creds.respawnIssuer().issue(w.a);
    expect(prepared.ok).toBe(true);
    expect(w.creds.resolve(old.credential.reveal())).toEqual({ kind: "revoked" });
    if (prepared.ok) prepared.giveBack();
    expect(w.creds.resolve(old.credential.reveal())).toMatchObject({ kind: "seat", seat: w.a });
  });

  it("does not undo an operator revocation made while a respawn was prepared", () => {
    const w = world();
    const old = must(w.creds.mint(w.a, "gen-1", "launch"));
    w.register(w.a, "a@rig-c", "gen-1");
    const prepared = w.creds.respawnIssuer().issue(w.a);
    expect(prepared.ok).toBe(true);
    w.creds.revoke(w.a, "operator");
    if (prepared.ok) prepared.giveBack();
    expect(w.creds.resolve(old.credential.reveal())).toEqual({ kind: "revoked" });
  });

  it("does not undo a rig archive made while a respawn was prepared", () => {
    const w = world();
    const old = must(w.creds.mint(w.a, "gen-1", "launch"));
    w.register(w.a, "a@rig-c", "gen-1");
    const prepared = w.creds.respawnIssuer().issue(w.a);
    expect(prepared.ok).toBe(true);
    new SqliteRigRecords(w.db, w.composedRigRepo).archiveRig(w.rig);
    if (prepared.ok) prepared.giveBack();
    expect(w.creds.resolve(old.credential.reveal())).toEqual({ kind: "revoked" });
  });
  it("a launch's credential acts for its seat once the launch is registered, and names the seat's session", () => {
    const w = world();
    const minted = must(w.creds.mint(w.a, "gen-1", "launch"));
    expect(w.creds.resolve(minted.credential.reveal())).toEqual({ kind: "stale" }); // not yet registered: gen-1 is not current
    w.register(w.a, "a@rig-c", "gen-1");
    expect(w.creds.resolve(minted.credential.reveal())).toEqual({ kind: "seat", seat: w.a, generation: "gen-1", sessionName: "a@rig-c" });
  });

  it("invariant 1: the successor's registration makes the predecessor's credential stale, at that one write", () => {
    const w = world();
    const first = must(w.creds.mint(w.a, "gen-1", "launch"));
    w.register(w.a, "a@rig-c", "gen-1");
    const second = must(w.creds.mint(w.a, "gen-2", "handover"));
    expect(w.creds.resolve(first.credential.reveal())).toMatchObject({ kind: "seat" }); // the successor is not registered yet
    expect(w.creds.resolve(second.credential.reveal())).toEqual({ kind: "stale" });
    w.register(w.a, "a@rig-c", "gen-2");
    expect(w.creds.resolve(first.credential.reveal())).toEqual({ kind: "stale" });
    expect(w.creds.resolve(second.credential.reveal())).toMatchObject({ kind: "seat", generation: "gen-2" });
  });

  it("invariant 2: within one generation a respawn's credential supersedes the one it replaced", () => {
    const w = world();
    const launched = must(w.creds.mint(w.a, "gen-1", "launch"));
    w.register(w.a, "a@rig-c", "gen-1");
    const respawned = must(w.creds.mintForCurrent(w.a));
    expect(w.creds.resolve(launched.credential.reveal())).toEqual({ kind: "stale" });
    expect(w.creds.resolve(respawned.credential.reveal())).toMatchObject({ kind: "seat", seat: w.a, generation: "gen-1" });
  });

  it("invariant 3: a revoked credential acts for nobody, and only that seat's are revoked", () => {
    const w = world();
    const a = must(w.creds.mint(w.a, "gen-a", "launch"));
    const b = must(w.creds.mint(w.b, "gen-b", "launch"));
    w.register(w.a, "a@rig-c", "gen-a");
    w.register(w.b, "b@rig-c", "gen-b");
    expect(w.creds.revoke(w.a, "operator")).toBe(1);
    expect(w.creds.resolve(a.credential.reveal())).toEqual({ kind: "revoked" });
    expect(w.creds.resolve(b.credential.reveal())).toMatchObject({ kind: "seat", seat: w.b });
    expect(w.creds.ready(w.a)).toBe(false);
    expect(w.creds.ready(w.b)).toBe(true);
  });

  it("invariant 4: an abandoned respawn gives its credential back, so the running process keeps acting", () => {
    const w = world();
    const launched = must(w.creds.mint(w.a, "gen-1", "launch"));
    w.register(w.a, "a@rig-c", "gen-1");
    const failed = w.creds.mintForCurrent(w.a);
    w.creds.abandon(failed);
    expect(w.creds.resolve(launched.credential.reveal())).toMatchObject({ kind: "seat", seat: w.a });
    expect(w.creds.resolve(must(failed).credential.reveal())).toEqual({ kind: "unknown" });
  });

  it("invariant 5: no generation, no credential", () => {
    const w = world();
    expect(w.creds.mint(w.a, null, "launch")).toBeNull();
    expect(w.creds.mintForCurrent(w.a)).toBeNull(); // no tenure yet
    expect((w.db.prepare("SELECT COUNT(*) AS n FROM seat_credentials").get() as { n: number }).n).toBe(0);
  });

  it("invariant 6: a value of the wrong shape is unknown, an empty header is absent, a well-formed stranger is unknown", () => {
    const w = world();
    expect(w.creds.resolve(undefined)).toEqual({ kind: "absent" });
    expect(w.creds.resolve("  ")).toEqual({ kind: "absent" });
    expect(w.creds.resolve("a@rig-c")).toEqual({ kind: "unknown" });
    expect(w.creds.resolve(`${SEAT_CREDENTIAL_PREFIX}${"z".repeat(43)}`)).toEqual({ kind: "unknown" });
  });

  it("removing the seat's node removes its credentials (cascade), so its credential is unknown", () => {
    const w = world();
    const minted = must(w.creds.mint(w.a, "gen-1", "launch"));
    w.register(w.a, "a@rig-c", "gen-1");
    new SqliteRigRecords(w.db, w.composedRigRepo).removeNode(w.rig, w.a, ["a@rig-c"]); // the real removal path, as rig remove and shrink take it
    expect(w.creds.resolve(minted.credential.reveal())).toEqual({ kind: "unknown" });
  });

  it("archiving a rig revokes its credentials without affecting another rig", () => {
    const w = world();
    const otherRig = w.rigRepo.createRig("other").id;
    const otherSeat = w.rigRepo.addNode(otherRig, mintLogicalId("other")).id;
    const old = must(w.creds.mint(w.a, "gen-a", "launch"));
    const other = must(w.creds.mint(otherSeat, "gen-b", "launch"));
    w.register(w.a, "a@rig-c", "gen-a");
    w.register(otherSeat, "other@other", "gen-b");
    new SqliteRigRecords(w.db, w.composedRigRepo).archiveRig(w.rig);
    expect(w.creds.resolve(old.credential.reveal())).toEqual({ kind: "revoked" });
    expect(w.creds.resolve(other.credential.reveal())).toMatchObject({ kind: "seat", seat: otherSeat });
  });

  it("prunes only credentials revoked more than 30 days ago", () => {
    const w = world();
    const expired = must(w.creds.mint(w.a, "gen-a", "launch"));
    const recent = must(w.creds.mint(w.b, "gen-b", "launch"));
    w.register(w.a, "a@rig-c", "gen-a");
    w.register(w.b, "b@rig-c", "gen-b");
    w.creds.revoke(w.a, "operator");
    w.creds.revoke(w.b, "operator");
    w.db.prepare("UPDATE seat_credentials SET revoked_at = datetime('now', '-31 days') WHERE id = ?").run(expired.id);
    expect(w.store.pruneExpiredRevocations()).toBe(1);
    expect(w.creds.resolve(expired.credential.reveal())).toEqual({ kind: "unknown" });
    expect(w.creds.resolve(recent.credential.reveal())).toEqual({ kind: "revoked" });
  });

  it("does not prune a revocation if it would make an older credential current", () => {
    const w = world();
    const older = must(w.creds.mint(w.a, "gen-1", "launch"));
    const newer = must(w.creds.mint(w.a, "gen-1", "respawn"));
    w.register(w.a, "a@rig-c", "gen-1");
    w.db.prepare("UPDATE seat_credentials SET revoked_at = datetime('now', '-31 days'), revoke_reason = 'operator' WHERE id = ?").run(newer.id);
    expect(w.store.pruneExpiredRevocations()).toBe(0);
    expect(w.creds.resolve(older.credential.reveal())).toEqual({ kind: "stale" });
    expect(w.creds.resolve(newer.credential.reveal())).toEqual({ kind: "revoked" });
  });

  it("the store keeps a digest, never the value", () => {
    const w = world();
    const minted = must(w.creds.mint(w.a, "gen-1", "launch"));
    const rows = w.db.prepare("SELECT * FROM seat_credentials").all();
    expect(JSON.stringify(rows)).not.toContain(minted.credential.reveal());
    expect(JSON.stringify(rows)).not.toContain(minted.credential.reveal().slice(SEAT_CREDENTIAL_PREFIX.length));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ launch_kind: "launch", generation: "gen-1" });
    expect((rows[0] as { digest: string }).digest).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("workspaces-y6h49 (review-258 F2): unwinding the credential of a handover that did not commit", () => {
  it("a revoke that fails once is retried once, and the credential is then revoked", () => {
    const w = world();
    w.register(w.a, "a@rig-c", "g1");
    const minted = must(w.creds.mint(w.a, "g2", "handover"));
    const real = w.store.revokeRecord.bind(w.store);
    const revoke = vi.spyOn(w.store, "revokeRecord").mockImplementationOnce(() => { throw new Error("injected busy store"); }).mockImplementation(real);
    expect(w.creds.unwindHandover(minted, true)).toBe("revoked");
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(w.creds.resolve(minted.credential.reveal())).toEqual({ kind: "revoked" });
  });

  it("a revoke that fails on the retry too answers unrevoked, never throws, and the store still holds the credential live", () => {
    const w = world();
    w.register(w.a, "a@rig-c", "g1");
    const minted = must(w.creds.mint(w.a, "g2", "handover"));
    const revoke = vi.spyOn(w.store, "revokeRecord").mockImplementation(() => { throw new Error("injected store failure"); });
    expect(w.creds.unwindHandover(minted, true)).toBe("unrevoked");
    expect(revoke).toHaveBeenCalledTimes(2);
    expect(w.store.liveIds(w.a)).toContain(minted.id);
  });

  it("CONTROL: a revoke that succeeds first time is tried once; before the successor started the credential is given back", () => {
    const w = world();
    w.register(w.a, "a@rig-c", "g1");
    const started = must(w.creds.mint(w.a, "g2", "handover"));
    const revoke = vi.spyOn(w.store, "revokeRecord");
    expect(w.creds.unwindHandover(started, true)).toBe("revoked");
    expect(revoke).toHaveBeenCalledTimes(1);
    const unused = must(w.creds.mint(w.a, "g3", "handover"));
    expect(w.creds.unwindHandover(unused, false)).toBe("given_back");
    expect(w.creds.resolve(unused.credential.reveal())).toEqual({ kind: "unknown" });
    expect(w.creds.unwindHandover(null, true)).toBe("none");
  });
});
