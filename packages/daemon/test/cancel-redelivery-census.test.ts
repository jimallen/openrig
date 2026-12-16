import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { parseInstant } from "../src/domain/time-values.js";
import Database from "better-sqlite3";
import fs from "node:fs";
import nodePath from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { carryIdOf } from "../src/domain/seat-messaging/message-store.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createApp } from "../src/server.js";
import { createTestApp } from "./helpers/test-app.js";
import { UNATTRIBUTED_OPERATOR } from "../src/routes/transport.js";
import { NOOP_DIAGNOSTIC_SINK } from "../src/domain/diagnostic-sink.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import type { SettingsFile } from "../src/domain/user-settings/settings-file.js";
import { must } from "./helpers/must.js";

/** config.json in memory, naming the operator seat when one is given: the one setting these routes read. */
function settingsWith(operatorSeat: string): SettingsStore {
  const content = operatorSeat ? JSON.stringify({ workspace: { operatorSeatName: operatorSeat } }) : null;
  const file: SettingsFile = {
    path: "/mem/.openrig/config.json",
    read: () => (content === null ? { ok: false, problem: "missing", message: "no config.json" } : { ok: true, content }),
    exists: () => content !== null,
    write: () => { throw new Error("these rows never write settings"); },
    remove: () => undefined,
  };
  return new SettingsStore(file, "/mem", {}, NOOP_DIAGNOSTIC_SINK);
}

/**
 * workspaces-ulss: a failed fresh launch left 61 re-deliveries queued ahead of a seat's current work, and the rig's CoS could not end them:
 * a re-delivery keeps its original sender, and cancel-message let only that sender or the host's one operator seat close a message
 * (exec-cos@eztrack, stu, 2026-11-21). Decision (CoS 2026-11-22, B): a re-delivery, and only a re-delivery, may also be ended by any seat
 * of the destination seat's own rig, recorded by name with its reason; and one verb ends a seat's open re-deliveries together.
 *
 * The real server (createApp) with its real transport routes, over a database with two rigs: `test` (the destination worker@test and its
 * sibling) and `other` (stranger@other).
 */
function fixture(operatorSeat = "") {
  const db = new Database(":memory:"); migrate(db, ALL_MIGRATIONS);
  db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test'),('rig2','other');
    INSERT INTO nodes(id,rig_id,logical_id) VALUES ('a','rig','worker'),('b','rig','sibling'),('c','rig2','stranger');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','worker@test','%1'),('bb','b','sibling@test','%2'),('bc','c','stranger@other','%3');
    INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga','a',1,'g1','fresh'),('gb','b',1,'g2','fresh'),('gc','c',1,'g3','fresh');
    INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','worker@test','running'),('sb','b','sibling@test','running'),('sc','c','stranger@other','running');`);
  const guard = composeSeatDeliveryGuard(db, (name) => resolveGuardTarget(db, name));
  const tmux = new TmuxAdapter(() => Promise.resolve(""));
  tmux.deliveryGuard = guard;
  const outbox = new OutboxHandler(db);
  const setup = createTestApp(db, { tmux });
  const store = new MessageStore(db);
  const app = createApp({ ...setup.appDependencies, outboxHandler: outbox, seatMessages: store, settingsStore: settingsWith(operatorSeat) });
  const send = (path: string, session: string | null, body?: unknown) => app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...(session ? { "x-openrig-session": session } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  /** An original the seat's old occupant took, and the re-delivery a relaunch made of it: by the real carry path,
   *  MessageStore.handOverFromRetiringOccupant, the one writer of a re-delivery's provenance. */
  const taken = (original: string, seat = "worker@test", sender = "lead@test"): string => {
    store.accept({ messageClass: "content", id: messageId(original), seat, sender, body: `body ${original}` }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), seat));
    db.prepare("UPDATE outbox_entries SET message_state = 'received', delivery_state = 'delivered', gate_recorded_at = '2026-11-17T22:00:00.000Z' WHERE outbox_id = ?").run(original);
    const carried = store.handOverFromRetiringOccupant(seat, parseInstant("2026-11-17T00:00:00.000Z"), "abcd1234", targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), seat)).carried.find((c) => c.original === original);
    expect(carried?.id).toBe(carryIdOf(original, "abcd1234"));
    return must(carried).id;
  };
  const open = (id: string, seat = "worker@test", sender = "lead@test") => { store.accept({ messageClass: "content", id: messageId(id), seat, sender, body: `body ${id}` }, targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), seat)); return id; };
  const row = (id: string) => db.prepare("SELECT message_state AS state, retired_by AS by, retirement_reason AS why FROM outbox_entries WHERE outbox_id = ?").get(id) as { state: string; by: string | null; why: string | null };
  return { db, send, taken, open, row };
}
type Fixture = ReturnType<typeof fixture>;

const cancelOne = (f: Fixture, id: string, session: string | null) =>
  f.send(`/api/transport/cancel-message/${encodeURIComponent("worker@test")}/${encodeURIComponent(id)}`, session, { reason: "stale re-delivery" });
const cancelAll = (f: Fixture, session: string | null, body: unknown = { reason: "stale re-deliveries after a failed launch" }) =>
  f.send(`/api/transport/cancel-redeliveries/${encodeURIComponent("worker@test")}`, session, body);

describe("workspaces-ulss: cancel-message lets the destination seat's own rig end a re-delivery, and only a re-delivery", () => {
  it.each(["original", "re-delivery"] as const)("the sender from another rig may cancel its %s", async (kind) => {
    const f = fixture();
    const id = kind === "original" ? f.open("sender-original", "worker@test", "stranger@other") : f.taken("sender-carry", "worker@test", "stranger@other");
    expect((await cancelOne(f, id, "stranger@other")).status).toBe(200);
    expect(f.row(id)).toEqual({ state: "undeliverable", by: "stranger@other", why: "stale re-delivery" });
    f.db.close();
  });

  it("a seat of the destination's rig ends a re-delivery it did not send, and is recorded by name with its reason", async () => {
    const f = fixture(); const carry = f.taken("m1");
    expect((await cancelOne(f, carry, "sibling@test")).status).toBe(200);
    expect(f.row(carry)).toEqual({ state: "undeliverable", by: "sibling@test", why: "stale re-delivery" });
    expect(f.row("m1").state).toBe("received");                 // the original stays a true record of what the old occupant took
    f.db.close();
  });

  it("the same seat may not end an ORIGINAL message it did not send: 403, and the message stays open", async () => {
    const f = fixture(); f.open("m2");
    expect((await cancelOne(f, "m2", "sibling@test")).status).toBe(403);
    expect(f.row("m2")).toMatchObject({ state: "accepted", by: null });
    f.db.close();
  });

  it("a seat of another rig may not end the re-delivery: 403", async () => {
    const f = fixture(); const carry = f.taken("m1");
    expect((await cancelOne(f, carry, "stranger@other")).status).toBe(403);
    expect(f.row(carry)).toMatchObject({ state: "accepted", by: null });
    f.db.close();
  });

  it("a seat name no session answers is not of the destination's rig: 403", async () => {
    const f = fixture(); const carry = f.taken("m1");
    expect((await cancelOne(f, carry, "ghost@test")).status).toBe(403);
    expect(f.row(carry).state).toBe("accepted");
    f.db.close();
  });

  it("an id shaped like a re-delivery whose original is not this seat's is not a re-delivery: 403", async () => {
    const f = fixture(); f.open("m3", "sibling@test");
    const lookalike = f.open(carryIdOf("m3", "abcd1234"));    // a caller may mint this id; m3 went to another seat
    expect((await cancelOne(f, lookalike, "sibling@test")).status).toBe(403);
    expect(f.row(lookalike).state).toBe("accepted");
    f.db.close();
  });
});

// verify-sec FAIL (2026-11-22, probe ulss-lookalike-probe.test.ts): an id is the caller's to shape. A caller-minted ORIGINAL whose id ends
// `.relaunch-<tag>`, to the same seat, beside a real message of the stem's id, was taken for a re-delivery and ended by a sibling seat.
// CoS ruling: provenance is daemon-owned and persisted (message_redelivery_of), written only by the carry path.
describe("workspaces-ulss: a re-delivery is known by the provenance the carry path writes, never by its id", () => {
  it("cancel-message: a caller-minted carry-shaped original to the same seat, beside its stem's message, is not a re-delivery: 403", async () => {
    const f = fixture(); f.open("m1");
    const forged = f.open("m1.relaunch-abcd1234");
    expect((await cancelOne(f, forged, "sibling@test")).status).toBe(403);
    expect(f.row(forged)).toMatchObject({ state: "accepted", by: null });
    f.db.close();
  });

  it("cancel-redeliveries: the same forged original is not ended, and a real re-delivery beside it is", async () => {
    const f = fixture(); f.open("m2");
    const forged = f.open("m2.relaunch-beefcafe");
    const real = f.taken("m3");
    expect(await (await cancelAll(f, "sibling@test")).json()).toEqual({ ok: true, seat: "worker@test", cancelled: [real] });
    expect(f.row(forged)).toMatchObject({ state: "accepted", by: null });
    f.db.close();
  });

  it("the provenance column has one writer: the carry path in MessageStore.handOverFromRetiringOccupant", () => {
    const src = fileURLToPath(new URL("../src/", import.meta.url));
    const files = (fs.readdirSync(src, { recursive: true }) as string[]).filter((name) => name.endsWith(".ts"))
      .filter((name) => fs.readFileSync(nodePath.join(src, name), "utf8").includes("message_redelivery_of")).sort();
    expect(files.length).toBeGreaterThan(0);                  // positive control: the census sees the column at all
    // The writer is one statement (below); the readers are the store and the queued-messages adapter (workspaces-jif0).
    // workspaces-pocg.17: the class (and with it the one writing statement) lives in the outbox adapter now; the domain file still NAMES the column in its port's doc comments.
    expect(files).toEqual(["adapters/sqlite-outbox-entries.ts", "adapters/sqlite-queued-messages.ts", "db/migrations/134_outbox_redelivery_of.ts", "domain/seat-messaging/message-store.ts"]);
    const domainStore = fs.readFileSync(nodePath.join(src, "domain/seat-messaging/message-store.ts"), "utf8");
    expect(domainStore.split("\n").filter((line) => /message_redelivery_of\s*=/.test(line)), "the domain file holds no writing statement").toEqual([]);
    const store = fs.readFileSync(nodePath.join(src, "adapters/sqlite-outbox-entries.ts"), "utf8");
    const writes = store.split("\n").filter((line) => /message_redelivery_of\s*=/.test(line));
    expect(writes).toHaveLength(1);
    // the class, not the SeatMessages port declared above it (workspaces-pocg.9 U11a-1): the writer is the class's statement
    const cls = store.indexOf("export class MessageStore");
    const carry = store.slice(store.indexOf("  handOverFromRetiringOccupant(", cls), store.indexOf("  countTakenSince(", cls));
    expect(carry).toContain(must(writes[0]).trim());
  });

  it("workspaces-jif0: the message the pump reads carries its provenance from the column: a carry row names its original, a caller-shaped id names nothing", () => {
    const f = fixture();
    const carried = f.taken("m9");
    f.open(carryIdOf("m9", "ffff0000"), "sibling@test");       // a caller's id in the carry shape, on another seat, no provenance
    const store = new MessageStore(f.db);
    expect(store.headOf("worker@test")?.id).toBe(carried);
    expect(store.headOf("worker@test")?.redeliveryOf).toBe("m9");
    expect(store.headOf("sibling@test")?.redeliveryOf).toBeNull();
  });

  it("workspaces-jif0: nothing in src decides 'is a re-delivery' from an id's shape; the decoder is named only in the store that owns it", () => {
    const src = fileURLToPath(new URL("../src/", import.meta.url));
    const all = (fs.readdirSync(src, { recursive: true }) as string[]).filter((name) => name.endsWith(".ts")).sort();
    expect(all.length).toBeGreaterThan(500);                  // positive control: the census walks the whole tree
    const reads = all.filter((name) => fs.readFileSync(nodePath.join(src, name), "utf8").includes("carryOriginOf"));
    expect(reads).toEqual(["domain/seat-messaging/message-store.ts"]);
  });
});

describe("workspaces-ulss: rig seat cancel-redeliveries ends a seat's open re-deliveries together", () => {
  it("a seat of the destination's rig ends every open re-delivery to it, and nothing else; each is recorded by name with the reason", async () => {
    const f = fixture();
    const carries = [f.taken("m1"), f.taken("m2", "worker@test", "exec-cos@test"), f.taken("m3")];
    f.open("current");                                         // current work: not a re-delivery
    const elsewhere = f.taken("s1", "sibling@test");           // another seat's re-delivery
    const res = await cancelAll(f, "sibling@test");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, seat: "worker@test", cancelled: [...carries].sort() });
    for (const id of carries) expect(f.row(id)).toEqual({ state: "undeliverable", by: "sibling@test", why: "stale re-deliveries after a failed launch" });
    expect(f.row("current").state).toBe("accepted");
    expect(f.row(elsewhere).state).toBe("accepted");
    expect(f.row("m1").state).toBe("received");
    f.db.close();
  });

  it("a re-delivery already received is not open: it is left as it is", async () => {
    const f = fixture(); const done = f.taken("m1"); const pending = f.taken("m2");
    f.db.prepare("UPDATE outbox_entries SET message_state = 'received', delivery_state = 'delivered' WHERE outbox_id = ?").run(done);
    expect(await (await cancelAll(f, "sibling@test")).json()).toEqual({ ok: true, seat: "worker@test", cancelled: [pending] });
    expect(f.row(done).state).toBe("received");
    f.db.close();
  });

  it("requires a reason: 400, and nothing changes", async () => {
    const f = fixture(); const carry = f.taken("m1");
    expect((await cancelAll(f, "sibling@test", {})).status).toBe(400);
    expect((await cancelAll(f, "sibling@test", { reason: "  " })).status).toBe(400);
    expect(f.row(carry).state).toBe("accepted");
    f.db.close();
  });

  it("a seat of another rig is refused: 403, and nothing changes", async () => {
    const f = fixture(); const carry = f.taken("m1");
    expect((await cancelAll(f, "stranger@other")).status).toBe(403);
    expect(f.row(carry).state).toBe("accepted");
    f.db.close();
  });

  it("the original sender of one re-delivery is not, by that, allowed to end the others: 403", async () => {
    const f = fixture(); const carry = f.taken("m1", "worker@test", "stranger@other");
    expect((await cancelAll(f, "stranger@other")).status).toBe(403);
    expect(f.row(carry).state).toBe("accepted");
    f.db.close();
  });

  it("a seat no session answers, on a seat no session answers, is of no rig: 403, and the re-delivery to it stays open", async () => {
    const f = fixture(); const carry = f.taken("m1", "nobody@nowhere");
    expect((await f.send(`/api/transport/cancel-redeliveries/${encodeURIComponent("nobody@nowhere")}`, "ghost@nowhere", { reason: "x" })).status).toBe(403);
    expect(f.row(carry).state).toBe("accepted");
    f.db.close();
  });

  // workspaces-xfpt N4 (verify-sec): the full-body read admits the exact destination; cancel-redeliveries does not (allowDestination=false).
  // Only a seat no session answers shows it: a live destination shares its own rig and is admitted by that rule instead.
  it("the destination seat itself, when no session answers it, is not thereby allowed: 403, and the re-delivery stays open", async () => {
    const f = fixture(); const carry = f.taken("m1", "nobody@nowhere");
    expect((await f.send(`/api/transport/cancel-redeliveries/${encodeURIComponent("nobody@nowhere")}`, "nobody@nowhere", { reason: "x" })).status).toBe(403);
    expect(f.row(carry).state).toBe("accepted");
    f.db.close();
  });

  it("the operator seat is allowed, and recorded by name", async () => {
    const f = fixture("operator@kernel"); const carry = f.taken("m1");
    expect((await cancelAll(f, "operator@kernel")).status).toBe(200);
    expect(f.row(carry)).toMatchObject({ state: "undeliverable", by: "operator@kernel" });
    f.db.close();
  });

  // workspaces-06u5: no seat identity from a trusted peer (in-process here; the /api gate refuses an outside one) is the person at the
  // keyboard, with no bearer.
  it("a plain shell (no seat identity, no bearer) is the person at the keyboard: allowed, and recorded as such", async () => {
    const f = fixture(); const carry = f.taken("m1");
    expect((await cancelAll(f, null)).status).toBe(200);
    expect(f.row(carry)).toMatchObject({ state: "undeliverable", by: UNATTRIBUTED_OPERATOR });
    f.db.close();
  });

  it("no open re-delivery: 200, and the answer says none was cancelled", async () => {
    const f = fixture(); f.open("current");
    expect(await (await cancelAll(f, "sibling@test")).json()).toEqual({ ok: true, seat: "worker@test", cancelled: [] });
    expect(f.row("current").state).toBe("accepted");
    f.db.close();
  });
});
