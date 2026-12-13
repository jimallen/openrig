import { readFileSync } from "node:fs";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteQueuedMessages } from "../src/adapters/sqlite-queued-messages.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createApp } from "../src/server.js";
import { createTestApp } from "./helpers/test-app.js";

/**
 * workspaces-pocg.9.11: the transport and seat routes join one message across ports. cancel-message finds the row through the outbox and closes
 * it through the seat-message lane; the queued list reads the lane's open rows for a seat whose outbox the send routes write. All three are one
 * table (outbox_entries). createApp accepted a lane on another connection from the outbox, so a live message read as gone: cancel-message
 * answered 409 "not open" for an open message, and the queued list showed none of a seat's open rows. createApp now refuses both splits, as
 * pocg.9.2 and pocg.9.12 do for a delivery guard and a transport. The D3 fallback (no lane given: a store over the outbox's own connection)
 * and compositions with either side absent are untouched.
 *
 * Each split row asserts the refusal; if createApp accepts the split (the base), the row goes on to the route and asserts the live message is
 * answered as live, which is the reported symptom failing.
 */
function database(): Database.Database {
  const db = new Database(":memory:");
  migrate(db, ALL_MIGRATIONS);
  db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test');
    INSERT INTO nodes(id,rig_id,logical_id) VALUES ('a','rig','worker');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','worker@test','%1');
    INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga','a',1,'g1','fresh');
    INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','worker@test','running');`);
  return db;
}

/** One open message to worker@test, written where the send routes write it: the outbox's own database. */
function openMessage(db: Database.Database, id: string): void {
  new MessageStore(db).accept({ messageClass: "content", id: messageId(id), seat: "worker@test", sender: "lead@test", body: `body ${id}` },
    targetNodeAtAdmission(new DbSeatDirectory(db, new SqliteSessionRecords(db)), "worker@test"));
}

interface Lanes { seatMessages?: MessageStore; queuedMessages?: SqliteQueuedMessages }
function compose(db: Database.Database, outboxDb: Database.Database | undefined, lanes: Lanes): () => ReturnType<typeof createApp> {
  const setup = createTestApp(db, { tmux: new TmuxAdapter(() => Promise.resolve("")) });
  return () => createApp({ ...setup.appDependencies, ...(outboxDb ? { outboxHandler: new OutboxHandler(outboxDb) } : {}), ...lanes });
}

const cancel = (app: ReturnType<typeof createApp>, id: string) => app.request(`/api/transport/cancel-message/worker%40test/${id}`, {
  method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "pocg.9.11 probe" }),
});
const queued = async (app: ReturnType<typeof createApp>) => (await (await app.request("/api/seat/queued/worker%40test")).json()) as { total?: number };

const SEAT_TEXT = "createApp: seatMessages and outboxHandler must share the same db handle";
const QUEUED_TEXT = "createApp: queuedMessages and outboxHandler must share the same db handle";

/** The refusal, or, when createApp accepts the composition, the app it built. */
function attempt(build: () => ReturnType<typeof createApp>): { refused: string } | { app: ReturnType<typeof createApp> } {
  try { return { app: build() }; } catch (error) { return { refused: error instanceof Error ? error.message : String(error) }; }
}

describe("createApp: a seat-message lane on another connection from the outbox is refused (workspaces-pocg.9.11)", () => {
  it("seatMessages on another connection is refused; accepted, cancel-message calls an open message not open", async () => {
    const db = database();
    openMessage(db, "m-live");
    const got = attempt(compose(db, db, { seatMessages: new MessageStore(database()) }));
    if ("app" in got) {
      const res = await cancel(got.app, "m-live");
      expect({ status: res.status, body: await res.json() }).toEqual({ status: 200, body: { ok: true, id: "m-live" } });
    }
    expect(got).toEqual({ refused: SEAT_TEXT });
  });

  it("the same split with the outbox on the other side is refused too", () => {
    const db = database();
    expect(attempt(compose(db, database(), { seatMessages: new MessageStore(db) }))).toEqual({ refused: SEAT_TEXT });
  });

  it("queuedMessages on another connection is refused; accepted, the queued list shows none of the seat's open rows", async () => {
    const db = database();
    openMessage(db, "q-live");
    const got = attempt(compose(db, db, { seatMessages: new MessageStore(db), queuedMessages: new SqliteQueuedMessages(database()) }));
    if ("app" in got) expect((await queued(got.app)).total).toBe(1);
    expect(got).toEqual({ refused: QUEUED_TEXT });
  });

  it("the same split with the outbox on the other side is refused too (the lane given on the outbox's side)", () => {
    const db = database();
    const other = database();
    expect(attempt(compose(db, other, { seatMessages: new MessageStore(other), queuedMessages: new SqliteQueuedMessages(db) }))).toEqual({ refused: QUEUED_TEXT });
  });

  it("queuedMessages on another connection is refused when no seatMessages is given (the D3 fallback builds the lane over the outbox)", () => {
    const db = database();
    expect(attempt(compose(db, db, { queuedMessages: new SqliteQueuedMessages(database()) }))).toEqual({ refused: QUEUED_TEXT });
  });

  it("positive control: every port on one connection constructs, and both routes answer the live message", async () => {
    const db = database();
    openMessage(db, "c-live");
    const app = compose(db, db, { seatMessages: new MessageStore(db), queuedMessages: new SqliteQueuedMessages(db) })();
    expect((await queued(app)).total).toBe(1);
    expect((await cancel(app, "c-live")).status).toBe(200);
  });

  it("the D3 fallback constructs: an outbox with no lane given gets a store over the outbox's own connection", async () => {
    const db = database();
    openMessage(db, "f-live");
    const app = compose(db, db, {})();
    expect((await cancel(app, "f-live")).status).toBe(200);
  });

  it("partial compositions are untouched: a lane with no outbox constructs, even on another connection", () => {
    const db = database();
    expect(() => compose(db, undefined, { seatMessages: new MessageStore(database()), queuedMessages: new SqliteQueuedMessages(database()) })()).not.toThrow();
  });

  // workspaces-pocg.9.11 review F001: the connection question is the composition root's, asked of the adapter; the domain reader port does not
  // carry it (a fake of the port models no connection). Read at the source, as the domain port is a type and leaves no runtime trace.
  it("F001: the domain QueuedMessageReader port declares no connection question", () => {
    const port = readFileSync(new URL("../src/domain/seat-messaging/queued-messages.ts", import.meta.url), "utf8");
    expect(port).toContain("export interface QueuedMessageReader"); // positive control: the right file
    expect(port).not.toMatch(/sharesConnectionWith|isConnectionSharedBy/);
  });
});
