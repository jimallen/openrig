import { DeliveryAttributionLedger } from "../src/domain/seat-messaging/delivery-attribution.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
// workspaces-pocg.9 U11a-1 (verify-sec2 F4-R1, CoS ruling 23:00Z): the two transport cancel routes ask "do the actor and the seat share a rig?" over the OUTBOX'S own
// connection (through the SeatMessages port: store.actorSharesRigWith), never over the app's. createApp accepts an outbox on a different connection from the app's, so
// the two databases can disagree, and a named seat actor then gets the other database's answer. This matrix is the original base's behaviour (102eb7946, measured by the
// same probe run there: .workspaces/handoffs/workspaces-pocg.9-U11a-1.md), cell by cell: 2 routes x 3 compositions x {no actor, a named seat}.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createApp } from "../src/server.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { createTestApp } from "./helpers/test-app.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

const ACTOR = "actor@r";
const WORKER = "worker@r";
const MESSAGE_ID = "u11a1-seat-auth-message";
const SHELL_TOKEN = "kzjz-shell-token-0123456789";

type Route = "cancel-message" | "cancel-redeliveries";
type Composition = "same-connection" | "outbox-same-rig/app-split" | "outbox-split/app-same-rig";
type Cell = { status: number; state: string | null };

const openDbs: Database.Database[] = [];
afterEach(() => { for (const db of openDbs.splice(0)) if (db.open) db.close(); });

function seedMembership(rigRepo: RigRepository, sessions: SessionRegistry, prefix: string, sameRig: boolean): void {
  const actorRig = rigRepo.createRig(`${prefix}-actor`);
  const workerRig = sameRig ? actorRig : rigRepo.createRig(`${prefix}-worker`);
  for (const [name, logical, rig] of [[ACTOR, "dev.actor", actorRig], [WORKER, "dev.worker", workerRig]] as const) {
    const node = rigRepo.addNode(rig.id, logicalId(logical), { role: "worker", runtime: "claude-code" });
    sessions.registerSession(node.id, sessionName(name));
  }
}

async function cell(route: Route, composition: Composition, actor: "anonymous" | "named"): Promise<Cell> {
  const appDb = createDb(); migrate(appDb, ALL_MIGRATIONS); openDbs.push(appDb);
  const appDeps = createTestApp(appDb);
  let outboxDb = appDb;
  if (composition === "same-connection") {
    seedMembership(appDeps.rigRepo, appDeps.sessionRegistry, "shared", true);
  } else {
    seedMembership(appDeps.rigRepo, appDeps.sessionRegistry, "app", composition === "outbox-split/app-same-rig");
    outboxDb = createDb(); migrate(outboxDb, ALL_MIGRATIONS); openDbs.push(outboxDb);
    seedMembership(new RigRepository(new SqliteRigRepositoryRecords(outboxDb)), new SessionRegistry(outboxDb, new SqliteSessionRecords(outboxDb)), "outbox", composition === "outbox-same-rig/app-split");
  }
  const outbox = new OutboxHandler(outboxDb, new DeliveryAttributionLedger());
  outbox.record({ outboxId: MESSAGE_ID, senderSession: "sender@other", destinationSession: WORKER, body: "awaiting a gate", identityProvenance: "transport:v1", messageState: "accepted" }, targetNodeAtAdmission(testOutboxPorts(outbox.db).seatDirectory, WORKER));
  outboxDb.prepare("UPDATE outbox_entries SET message_redelivery_of = ? WHERE outbox_id = ?").run("original-message", MESSAGE_ID);
  // workspaces-kzjz D2: a request with no seat identity is the person at the shell only with a bearer this daemon holds, so the daemon holds
  // one and every cell presents it, as the CLI does; the anonymous column stays the person at the shell, and the matrix still compares compositions.
  const app = createApp({ ...appDeps, outboxHandler: outbox, terminalBearerToken: SHELL_TOKEN });
  const path = route === "cancel-message" ? `/api/transport/cancel-message/${WORKER}/${MESSAGE_ID}` : `/api/transport/cancel-redeliveries/${WORKER}`;
  const response = await app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${SHELL_TOKEN}`, ...(actor === "named" ? { "X-OpenRig-Session": ACTOR } : {}) },
    body: JSON.stringify({ reason: "seat-authorization matrix" }),
  });
  await response.text();
  const row = outboxDb.prepare("SELECT message_state AS state FROM outbox_entries WHERE outbox_id = ?").get(MESSAGE_ID) as { state: string | null } | undefined;
  return { status: response.status, state: row?.state ?? null };
}

/** What the ORIGINAL base (102eb7946) answered in each cell, measured by this same probe run at that commit. */
const BASE: Record<Route, Record<Composition, Record<"anonymous" | "named", Cell>>> = {
  "cancel-message": {
    "same-connection": { anonymous: { status: 200, state: "undeliverable" }, named: { status: 200, state: "undeliverable" } },
    "outbox-same-rig/app-split": { anonymous: { status: 200, state: "undeliverable" }, named: { status: 200, state: "undeliverable" } },
    "outbox-split/app-same-rig": { anonymous: { status: 200, state: "undeliverable" }, named: { status: 403, state: "accepted" } },
  },
  "cancel-redeliveries": {
    "same-connection": { anonymous: { status: 200, state: "undeliverable" }, named: { status: 200, state: "undeliverable" } },
    "outbox-same-rig/app-split": { anonymous: { status: 200, state: "undeliverable" }, named: { status: 200, state: "undeliverable" } },
    "outbox-split/app-same-rig": { anonymous: { status: 200, state: "undeliverable" }, named: { status: 403, state: "accepted" } },
  },
};

describe("the cancel routes' rig-membership question is asked over the outbox's own connection (verify-sec2 F4-R1)", () => {
  for (const route of ["cancel-message", "cancel-redeliveries"] as const) {
    for (const composition of ["same-connection", "outbox-same-rig/app-split", "outbox-split/app-same-rig"] as const) {
      for (const actor of ["anonymous", "named"] as const) {
        it(`${route}, ${composition}, ${actor} actor: the base's answer`, async () => {
          expect(await cell(route, composition, actor)).toEqual(BASE[route][composition][actor]);
        });
      }
    }
  }
  it("the matrix prints its measurement (the log the CoS reads)", async () => {
    const rows: Array<Record<string, unknown>> = [];
    for (const route of ["cancel-message", "cancel-redeliveries"] as const) {
      for (const composition of ["same-connection", "outbox-same-rig/app-split", "outbox-split/app-same-rig"] as const) {
        for (const actor of ["anonymous", "named"] as const) rows.push({ route, composition, actor, ...(await cell(route, composition, actor)) });
      }
    }
    console.log(`U11A1_SEAT_AUTH_MATRIX_JSON=${JSON.stringify(rows)}`);
    expect(rows).toHaveLength(12);
  });
});
