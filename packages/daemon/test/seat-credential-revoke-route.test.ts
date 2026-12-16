import { afterEach, describe, expect, it } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteSeatCredentialStore, cryptoSeatCredentialSource } from "../src/adapters/sqlite-seat-credentials.js";
import { SeatCredentials } from "../src/domain/seat-identity/seat-credentials.js";
import { logicalId } from "../src/domain/logical-id.js";
import { sessionName } from "../src/domain/session-name.js";
import { must } from "./helpers/must.js";

describe("operator credential revocation", () => {
  const db = createFullTestDb();
  afterEach(() => db.close());
  it("refuses an outside peer, needs no token from a trusted one, and records revocation without revealing the value", async () => {
    const records = new SqliteSessionRecords(db);
    const credentials = new SeatCredentials({ store: new SqliteSeatCredentialStore(db), source: cryptoSeatCredentialSource, records });
    const { app, rigRepo, eventBus } = createTestApp(db, { seatCredentials: credentials });
    const notified: string[] = [];
    eventBus.subscribe((event) => { if (event.type === "seat.credential_revoked") notified.push(event.type); });
    const rig = rigRepo.createRig("revocation-rig");
    const seat = rigRepo.addNode(rig.id, logicalId("dev.impl"));
    records.registerSession(seat.id, sessionName("dev-impl@revocation-rig"), { reservedGeneration: "g" });
    const credential = must(credentials.mint(seat.id, "g", "launch"));
    const path = "/api/seat/dev-impl%40revocation-rig/credential/revoke";
    // workspaces-06u5: the terminal bearer is gone; an outside peer is what is refused now.
    const outside = { incoming: { socket: { remoteAddress: "192.168.1.20", localAddress: "100.64.7.8" } }, outgoing: {} };
    const denied = await app.request(path, { method: "POST" }, outside);
    expect(denied.status).toBe(403);
    expect(credentials.resolve(credential.credential.reveal())).toMatchObject({ kind: "seat" });
    db.exec("CREATE TRIGGER reject_credential_audit BEFORE INSERT ON events WHEN NEW.type = 'seat.credential_revoked' BEGIN SELECT RAISE(ABORT, 'injected audit failure'); END");
    expect((await app.request(path, { method: "POST" })).status).toBe(500);
    expect(credentials.resolve(credential.credential.reveal())).toMatchObject({ kind: "seat" });
    expect(notified).toEqual([]);
    db.exec("DROP TRIGGER reject_credential_audit");
    const accepted = await app.request(path, { method: "POST" });
    expect(accepted.status).toBe(200);
    expect(await accepted.text()).not.toContain(credential.credential.reveal());
    expect(credentials.resolve(credential.credential.reveal())).toEqual({ kind: "revoked" });
    expect(db.prepare("SELECT COUNT(*) AS n FROM events WHERE type = 'seat.credential_revoked'").get()).toEqual({ n: 1 });
    expect(notified).toEqual(["seat.credential_revoked"]);
  });
});
