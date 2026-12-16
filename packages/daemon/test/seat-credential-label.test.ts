// workspaces-8en0 §7 (label mode, the release default): the X-OpenRig-Session header still decides the actor, exactly as before; a live seat
// credential for that same seat labels the row seat-credential:v1. Any other credential (another seat's, a stale one, a stranger, none) leaves
// the row transport:v1. Driven through the full app (createTestApp), so the server's resolution middleware is the one under test.
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createTestApp } from "./helpers/test-app.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatCredentialStore, cryptoSeatCredentialSource } from "../src/adapters/sqlite-seat-credentials.js";
import { SeatCredentials } from "../src/domain/seat-identity/seat-credentials.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { must } from "./helpers/must.js";

const open: Database.Database[] = [];
afterEach(() => { while (open.length) must(open.pop()).close(); });

function world() {
  const db = createDb(); migrate(db, ALL_MIGRATIONS); open.push(db); // all migrations: the full test DB leaves out 067, the provenance column
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const rig = rigRepo.createRig("rig").id;
  const me = rigRepo.addNode(rig, mintLogicalId("me")).id;
  const other = rigRepo.addNode(rig, mintLogicalId("other")).id;
  const records = new SqliteSessionRecords(db);
  const creds = new SeatCredentials({ store: new SqliteSeatCredentialStore(db), source: cryptoSeatCredentialSource, records });
  const launch = (seat: typeof me, name: string, generation: string) => {
    const minted = must(creds.mint(seat, generation, "launch"));
    records.registerSession(seat, mintSessionName(name), { reservedGeneration: generation });
    return minted.credential.reveal();
  };
  const { app } = createTestApp(db, { seatCredentials: creds });
  const create = async (headers: Record<string, string>) => {
    const res = await app.request("/api/queue/create", { method: "POST", headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify({ destinationSession: "dest@rig", body: "hi" }) });
    expect(res.status, await res.clone().text()).toBe(201);
    const { qitemId } = (await res.json()) as { qitemId: string };
    return (db.prepare("SELECT identity_provenance AS p, actor_session AS actor FROM queue_transitions WHERE qitem_id = ? ORDER BY rowid ASC LIMIT 1").get(qitemId) as { p: string; actor: string });
  };
  return { db, me, other, creds, launch, create };
}

describe("workspaces-8en0 label mode: the credential labels, the header still decides", () => {
  it("a live credential for the header's seat records seat-credential:v1, acting as that seat", async () => {
    const w = world();
    const cred = w.launch(w.me, "me@rig", "g-me");
    expect(await w.create({ "X-OpenRig-Session": "me@rig", "X-OpenRig-Seat-Credential": cred })).toMatchObject({ p: "seat-credential:v1", actor: "me@rig" });
  });

  it("another seat's credential, a stale one, a stranger or none: transport:v1, and the header's seat still acts", async () => {
    const w = world();
    const mine = w.launch(w.me, "me@rig", "g-me-1");
    const theirs = w.launch(w.other, "other@rig", "g-other");
    w.launch(w.me, "me@rig", "g-me-2"); // a relaunch: `mine` is stale now
    for (const presented of [theirs, mine, `orseat1_${"z".repeat(43)}`, undefined]) {
      const headers: Record<string, string> = { "X-OpenRig-Session": "me@rig", ...(presented ? { "X-OpenRig-Seat-Credential": presented } : {}) };
      expect(await w.create(headers), String(presented).slice(0, 12)).toMatchObject({ p: "transport:v1", actor: "me@rig" });
    }
  });

  it("a relayed seat-credential:v1 is one hop away here: relay:v1", async () => {
    const w = world();
    expect(await w.create({ "X-OpenRig-Session": "me@far", "X-OpenRig-Relay": "far", "X-OpenRig-Provenance": "seat-credential:v1" })).toMatchObject({ p: "relay:v1" });
  });
});
