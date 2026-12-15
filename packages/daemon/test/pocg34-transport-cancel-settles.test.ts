// workspaces-pocg.34 Q605: with the message pump off there is no hand-off, and the two transport cancel routes ended the row with the bare store's
// cancel. That skipped the retired-target handler's settlement: a replacement return whose last pending message was cancelled stayed unsealed until
// the next boot's sweep. The routes now cancel through the transport's settled cancel when there is no hand-off.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createApp } from "../src/server.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import type { SessionTransport } from "../src/domain/session-transport.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { createTestApp } from "./helpers/test-app.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { stubOf } from "./helpers/tmux-stub.js";

const WORKER = "worker@r";
const MESSAGE_ID = "pocg34-q605-message";
const openDbs: Database.Database[] = [];
afterEach(() => { for (const db of openDbs.splice(0)) if (db.open) db.close(); });

async function cancelWithoutPump(route: "cancel-message" | "cancel-redeliveries") {
  const db = createDb(); migrate(db, ALL_MIGRATIONS); openDbs.push(db);
  const deps = createTestApp(db);
  const outbox = new OutboxHandler(db);
  outbox.record({ messageClass: "content", outboxId: MESSAGE_ID, senderSession: "sender@other", destinationSession: WORKER, body: "awaiting a gate", identityProvenance: "transport:v1", messageState: "accepted" }, targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, WORKER));
  db.prepare("UPDATE outbox_entries SET message_redelivery_of = ? WHERE outbox_id = ?").run("original-message", MESSAGE_ID);
  const settled: { id: string; reason: string; actor: string | null }[] = [];
  // No messageHandOff: the pump is off. The settled cancel records the call; it changes no row, so a route that bypasses it leaves the row's state
  // changed by the bare store instead (the two are told apart by the row and by the record).
  const sessionTransport = stubOf<SessionTransport>({ outbox, messageCancel: (id, reason, actor) => { settled.push({ id, reason, actor }); return true; } });
  const app = createApp({ ...deps.appDependencies, outboxHandler: outbox, sessionTransport });
  const path = route === "cancel-message" ? `/api/transport/cancel-message/${WORKER}/${MESSAGE_ID}` : `/api/transport/cancel-redeliveries/${WORKER}`;
  const response = await app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: "q605" }) });
  const state = (db.prepare("SELECT message_state AS state FROM outbox_entries WHERE outbox_id = ?").get(MESSAGE_ID) as { state: string | null }).state;
  return { status: response.status, settled, state };
}

describe("pump-off cancels settle the message's replacement return (pocg.34 Q605)", () => {
  for (const route of ["cancel-message", "cancel-redeliveries"] as const) {
    it(`${route} goes through the transport's settled cancel when there is no pump hand-off`, async () => {
      const result = await cancelWithoutPump(route);
      expect(result.status).toBe(200);
      expect(result.settled.map((call) => [call.id, call.reason])).toEqual([[MESSAGE_ID, "q605"]]);
      expect(result.state).toBe("accepted");
    });
  }
});
