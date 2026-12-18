import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
// a5 / y4 review N2: a `--dangerously-interact` message that carries a paste-end sequence, sent to a seat whose typing guard
// is on. Pins today's behaviour; nothing here changes it.
//   * send() exempts dangerouslyInteract from the entry refusal (it may turn out to be unbracketed prompt input), so the
//     guard RETAINS the message with its body, ok:true / outcome "retained", and writes nothing to the pane.
//   * Nothing ever replays a retained body: the only transitions out of "retained" are retire (a person acknowledges
//     it) and idempotent readback of the same delivery id (which answers "retained" again). So the late refusal y4's
//     reviewer worried about (a replay without the flag meeting the delivery-time refusal) has no caller to happen
//     through; the only late outcomes are the ones asserted below.
//   * A second send of the same text WITHOUT the flag is refused at once and records nothing.
// (The delivery-time refusal itself, guard off, is pinned by y4-paste-input.test.ts.)
// Deployed chain: routes/transport.ts -> SessionTransport.send (startup.ts wires the real SeatDeliveryGuard).
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { type GuardTarget } from "../src/domain/seat-delivery-guard.js";
import { composeSeatDeliveryGuard } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import { setOffCommands, rigWords, closesCleanly } from "./helpers/shell-argv.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { must } from "./helpers/must.js";

const END = "\u001b[201~"; // literal: nothing imported from the module under test
const TEXT = `before${END}after`;

function fixture() {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE nodes(id TEXT PRIMARY KEY); INSERT INTO nodes VALUES ('a');");
  db.exec(outboxEntriesSchema.sql); db.exec(outboxTargetNodeSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
  const target: GuardTarget = { nodeId: mintNodeId("a"), session: "a", occupant: "g1", pane: "%1" };
  const guard = composeSeatDeliveryGuard(db, name => (name === "a" || name === "%1" ? target : null));
  const commands: string[] = [];
  const files: string[] = [];
  const tmux = new TmuxAdapter(command => { commands.push(command); return Promise.resolve(""); }, {
    writeFile: (_path, text) => { files.push(text);  return Promise.resolve(); }, unlink: async () => { await Promise.resolve(); },
    tmpName: () => "/inert/launch", bufferName: () => "inert-buffer",
  });
  tmux.deliveryGuard = guard;
  vi.spyOn(tmux, "listPanes").mockImplementation(() => Promise.resolve([{ id: "%1", index: 0, cwd: "", width: 80, height: 24, active: true }]));
  const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  tmuxAdapter: tmux, rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), sessionRecords: new SqliteSessionRecords(db), sleep: async () => { await Promise.resolve(); } });
  return { db, guard, outbox: new OutboxHandler(db), transport, commands, files };
}

describe("y4 N2: a retained --dangerously-interact message that carries a paste-end sequence", () => {
  it("is retained with its body, nothing is written, and retiring or disabling the guard never sends it", async () => {
    const f = fixture();
    await f.guard.set(mintNodeId("a"), true, "person", "draft");
    const first = await f.transport.send("a", TEXT, { dangerouslyInteract: true, reason: "drive it", deliveryId: "held-1", actorSession: "orch@r" });
    expect(first).toMatchObject({ ok: true, outcome: "retained", sent: false, outboxIds: ["held-1"] });
    // OF-288: the inspect command is set off; the full stop after it is the sentence's.
    expect(setOffCommands(must(first.warning)).map(rigWords)).toEqual([["seat", "held-messages", "a"]]);
    expect(closesCleanly(must(first.warning), must(setOffCommands(must(first.warning))[0]))).toBe(true);
    expect(f.outbox.getById("held-1")).toMatchObject({ deliveryState: "retained", body: TEXT, deliveredAt: null });
    await f.guard.set(mintNodeId("a"), false, "person", "new sends only");
    f.outbox.retire("held-1", mintNodeId("a"), "person", "read");
    expect(f.outbox.getById("held-1")).toMatchObject({ deliveryState: "retired", deliveredAt: null });
    expect(f.commands).toEqual([]);
    expect(f.files).toEqual([]);
    f.db.close();
  });

  it("the same id and body sent again without the flag is refused at the entry, and nothing is recorded or written", async () => {
    const f = fixture();
    await f.guard.set(mintNodeId("a"), true, "person", "draft");
    await f.transport.send("a", TEXT, { dangerouslyInteract: true, reason: "drive it", deliveryId: "held-2", actorSession: "orch@r" });
    const late = await f.transport.send("a", TEXT, { deliveryId: "held-2", actorSession: "orch@r" });
    expect(late).toMatchObject({ ok: false, reason: "paste_terminator_in_text", sent: false });
    expect(f.outbox.heldForNode(mintNodeId("a")).total).toBe(1);
    expect(f.commands).toEqual([]);
    f.db.close();
  });
});
