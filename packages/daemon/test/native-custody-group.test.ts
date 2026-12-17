import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { nodeId } from "../src/domain/node-id.js";
import { targetNode } from "../src/domain/seat-messaging/target-node.js";
import { parseInstant } from "../src/domain/time-values.js";
import { planNativeClaim, type NativeClaimRequest } from "../src/domain/native-custody.js";
import { must } from "./helpers/must.js";

const databases: ReturnType<typeof createDb>[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const db of databases.splice(0)) db.close(); });
function fixture() {
  const db = createDb(); migrate(db, ALL_MIGRATIONS); databases.push(db);
  return { db, outbox: new OutboxHandler(db) };
}
const node = nodeId("native-target");
const base: Omit<NativeClaimRequest, "rows"> = { writtenAt: parseInstant("2001-02-03T04:05:06.000Z"), transcriptPath: null,
  committed: false, nodeId: node, senderSession: "sender@rig", destinationSession: "seat@rig", body: "body", identityProvenance: null, messageClass: "content" };
const record = (outbox: OutboxHandler, id: string) => outbox.record({ messageClass: "content", outboxId: id, senderSession: base.senderSession,
  destinationSession: base.destinationSession, body: id }, targetNode.node(node));
const rows = (...ids: (string | null)[]) => ids.map((id, i) => ({ id, nonce: String(i).repeat(24) }));

describe("native claim policy", () => {
  it("chooses new, given, fresh, settled and refused paths from the row facts", () => {
    const facts = { id: "one", state: "sending" as const, former: undefined, hasCustody: false, committed: false };
    expect(planNativeClaim({ ...facts, id: null, state: null })).toEqual({ kind: "new_row" });
    expect(planNativeClaim({ ...facts, state: null })).toEqual({ kind: "new_row" });
    expect(planNativeClaim(facts)).toEqual({ kind: "existing", custody: "fresh", ifUnclaimed: { kind: "refuse", message: "native: row one is not claimable" } });
    expect(planNativeClaim({ ...facts, hasCustody: true })).toMatchObject({ custody: "given" });
    for (const former of ["delivered", "indeterminate", "retained", "retired"] as const) {
      expect(planNativeClaim({ ...facts, former, hasCustody: true })).toMatchObject({ custody: "none" });
    }
    for (const state of ["delivered", "failed", "indeterminate"] as const) {
      expect(planNativeClaim({ ...facts, state })).toMatchObject({ ifUnclaimed: { kind: "new_attempt" } });
      expect(planNativeClaim({ ...facts, state, committed: true })).toMatchObject({ ifUnclaimed: { kind: "refuse" } });
    }
  });
});

describe("native custody groups", () => {
  it("claims and completes two adopted rows in order", () => {
    const { outbox } = fixture(); record(outbox,"a"); record(outbox,"b");
    const custody = must(outbox.claimDelivery(["a","b"], "wake"));
    expect(outbox.claimNativeGroup({ ...base, rows: rows("a","b"), deliveryCustody: custody, committed: true })).toEqual([
      { id: "a", nonce: "0".repeat(24), created: false }, { id: "b", nonce: "1".repeat(24), created: false },
    ]);
    outbox.completeNativeWrites(["a","b"]);
    for (const id of ["a","b"]) expect(outbox.getById(id)).toMatchObject({ deliveryState: "sending", ackEvidence: "native_written" });
  });

  it("a returned pending row with settled former custody gets a new attempt", () => {
    const { outbox } = fixture();
    record(outbox, "settled");
    outbox.markDelivered("settled");
    const custody = must(outbox.claimDelivery(["settled"]));
    expect(custody.previous.map(row => row.state)).toEqual(["delivered"]);
    outbox.returnToPending("settled");
    expect(outbox.getById("settled")?.deliveryState).toBe("pending");
    const claims = outbox.claimNativeGroup({ ...base, rows: rows("settled"), deliveryCustody: custody });
    expect(claims).toEqual([{ id: "settled.r1", nonce: "0".repeat(24), created: true }]);
    expect(outbox.getById("settled")).toMatchObject({ deliveryState: "pending", deliveryPath: null });
    expect(outbox.getById("settled.r1")).toMatchObject({ deliveryState: "indeterminate", deliveryPath: "native" });
  });

  it("rolls back the first claim when the second committed row cannot be claimed", () => {
    const { outbox } = fixture(); record(outbox,"a"); record(outbox,"b");
    const custody = must(outbox.claimDelivery(["a","b"], "wake"));
    expect(outbox.claimNative("b", "f".repeat(24), base.writtenAt, null, custody)).toBe(true);
    expect(() => outbox.claimNativeGroup({ ...base, rows: rows("a","b"), deliveryCustody: custody, committed: true })).toThrow("native: row b is not claimable");
    expect(outbox.getById("a")).toMatchObject({ deliveryState: "sending", deliveryPath: null });
    expect(outbox.getById("b")).toMatchObject({ deliveryState: "indeterminate", deliveryPath: "native" });
  });

  it("releases created and adopted rows according to their origin", () => {
    const { outbox } = fixture(); record(outbox,"adopt");
    const claims = outbox.claimNativeGroup({ ...base, rows: rows("adopt", "new") });
    expect(claims.map(c => c.created)).toEqual([false,true]);
    outbox.releaseNativeClaims(claims);
    expect(outbox.getById("adopt")).toMatchObject({ deliveryState: "sending", deliveryPath: null });
    expect(outbox.getById("new")).toBeNull();
  });

  it("the outer caller rollback also undoes a group claim", () => {
    const { db, outbox } = fixture(); record(outbox, "outer");
    expect(() => db.transaction(() => {
      outbox.claimNativeGroup({ ...base, rows: rows("outer") });
      throw new Error("outer rollback");
    })()).toThrow("outer rollback");
    expect(outbox.getById("outer")).toMatchObject({ deliveryState: "pending", deliveryPath: null });
  });

  it("rolls back release when a later row throws", () => {
    const { outbox } = fixture(); const claims = outbox.claimNativeGroup({ ...base, rows: rows("a","b") });
    const original = outbox.releaseNativeClaim.bind(outbox);
    vi.spyOn(outbox, "releaseNativeClaim").mockImplementation((id, created) => { if (id === "b") throw new Error("second"); original(id, created); });
    expect(() => { outbox.releaseNativeClaims(claims); }).toThrow("second");
    expect(outbox.getById("a")).toMatchObject({ deliveryState: "indeterminate", ackEvidence: "native_unconfirmed" });
  });

  it("rolls back completion when a later row throws", () => {
    const { outbox } = fixture(); const claims = outbox.claimNativeGroup({ ...base, rows: rows("a","b") });
    const original = outbox.completeNativeWrite.bind(outbox);
    vi.spyOn(outbox, "completeNativeWrite").mockImplementation(id => { if (id === "b") throw new Error("second"); return original(id); });
    expect(() => { outbox.completeNativeWrites(claims.map(c => c.id)); }).toThrow("second");
    expect(outbox.getById("a")).toMatchObject({ deliveryState: "indeterminate", ackEvidence: "native_unconfirmed" });
  });
});
