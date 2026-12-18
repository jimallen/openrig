import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-hkrk: a same-id retry after `submit_failed` (the text is already in the pane, Enter failed) must not paste the text
// again. Driven through the real SessionTransport and MessageLedger on a private in-memory database, with a fake tmux. The
// control arm (the paste itself failed, `send_failed`) shows the retry instrument can see a second paste when one is allowed.
import { describe, expect, it, vi } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { logicalId } from "../src/domain/logical-id.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { sessionName } from "../src/domain/session-name.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
const ROUTES = ["deliveryId+forceTmux", "committedOutboxIds", "pumpAttempt"] as const;
const ID = "hkrk-retry";

async function firstFailureThenRetry(failAt: "enter" | "paste", route: (typeof ROUTES)[number]) {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  try {
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const records = new SqliteSessionRecords(db);
    const sessions = new SessionRegistry(records);
    const node = rigs.addNode(rigs.createRig("qa-a").id, logicalId("worker"), { runtime: "claude-code" });
    const seat = sessionName("shared@qa");
    const session = sessions.registerSession(node.id, seat);
    forceSessionStatus(sessions, session.id, "running");
    seedSeatBinding(sessions, node.id, { tmuxSession: seat, tmuxPane: "%1" });
    const ports = testOutboxPorts(db);
    const tmux = new TmuxAdapter(() => Promise.resolve(""), {
      writeFile: () => Promise.resolve(), unlink: () => Promise.resolve(), tmpName: () => "/inert/x", bufferName: () => "inert",
    });
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),
      seatWriter: new SqliteSeatWriter(db, sessions), outboxPorts: ports, host: fixedHostEnvironment(), tmuxAdapter: tmux,
      rigRepo: rigs, sessionRecords: records, sleep: () => Promise.resolve() });

    const pastes: string[] = [];
    vi.spyOn(tmux, "sendMessage").mockImplementation((_s, text) => {
      if (failAt === "paste") return Promise.resolve({ ok: false, code: "paste_refused", message: "paste refused" });
      pastes.push(text);
      return Promise.resolve({ ok: true });
    });
    vi.spyOn(tmux, "submitInput").mockImplementation(() =>
      Promise.resolve(failAt === "enter" ? { ok: false, code: "enter_refused", message: "enter refused" } : { ok: true }));

    const first = await transport.send(seat, "staged body", { deliveryId: ID, actorSession: "sender@qa", forceTmux: true });
    expect(first).toMatchObject({ ok: false, reason: failAt === "enter" ? "submit_failed" : "send_failed" });
    const afterFirst = ports.outbox.getById(ID);
    const pastesAfterFirst = pastes.length;

    // The retry's tmux succeeds: any second paste it is allowed to make is counted.
    vi.spyOn(tmux, "sendMessage").mockImplementation((_s, text) => { pastes.push(text); return Promise.resolve({ ok: true }); });
    vi.spyOn(tmux, "submitInput").mockResolvedValue({ ok: true });
    const opts = route === "committedOutboxIds" ? { committedOutboxIds: [ID], actorSession: "sender@qa" }
      : route === "pumpAttempt" ? { deliveryId: ID, pumpAttempt: true, actorSession: "sender@qa" }
      : { deliveryId: ID, actorSession: "sender@qa", forceTmux: true };
    const retry = await transport.send(seat, "staged body", opts);
    return { first, afterFirst, pastesAfterFirst, retry, pastes: pastes.length };
  } finally { db.close(); }
}

describe("workspaces-hkrk: a same-id retry after submit_failed", () => {
  for (const route of ROUTES) {
    it(`does not paste the staged text again (${route})`, async () => {
      const r = await firstFailureThenRetry("enter", route);
      expect(r.pastesAfterFirst).toBe(1);
      expect(r.afterFirst).toMatchObject({ deliveryState: "indeterminate", ackEvidence: "render_unconfirmed", ackDetail: "submit_failed" });
      expect(r.retry).toMatchObject({ ok: false, sent: false, reason: "delivery_outcome_unknown" });
      expect(r.pastes).toBe(1);
    });
    it(`control: a paste that failed is sent again (${route})`, async () => {
      const r = await firstFailureThenRetry("paste", route);
      expect(r.pastesAfterFirst).toBe(0);
      expect(r.afterFirst).toMatchObject({ deliveryState: "failed", ackEvidence: "send_failed" });
      // Only an explicit same-id resend may paste again; a committed or pump retry without custody types nothing.
      if (route === "deliveryId+forceTmux") expect(r.pastes).toBe(1);
      else { expect(r.retry).toMatchObject({ ok: false, sent: false, reason: "delivery_in_flight" }); expect(r.pastes).toBe(0); }
    });
  }
});
