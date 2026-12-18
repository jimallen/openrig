import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
// 43k2.54 (F422): whether a wake "may have landed" is the transport's typed answer, never a word in its error text. A paste
// that failed outright to a seat whose name holds "timeout" is a failed send, and the wake ladder must retry it; reading
// the session name out of the error text recorded it as unconfirmed, so the wake was never sent again (a lost wake).
// Real QueueRepository, SessionTransport, outbox and wake ladder on a private in-memory database, with a fake tmux
// (harness from hkrk-wake-submit-failed.test.ts).
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { composeQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { EventBus } from "../src/domain/event-bus.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { composeSeatDeliveryGuard, resolveGuardTarget } from "../src/adapters/sqlite-seat-delivery-guard.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { classifyWakeResult } from "../src/domain/queue-wake-ladder.js";
import { nativeFallbackOutcome } from "../src/domain/native-inbox-settlement.js";
import { composeRunWakeLadderTick as runWakeLadderTick } from "../src/adapters/sqlite-wake-ladder-composition.js";
import { must } from "./helpers/must.js";

const open: { close(): void }[] = [];
afterEach(() => { for (const db of open.splice(0)) db.close(); vi.restoreAllMocks(); });

async function wakeThenLadderRetry(failAt: "enter" | "paste" | "throw-before-paste" | "throw-after-paste", seat: string) {
  const db = createDb(); migrate(db, ALL_MIGRATIONS); open.push(db);
  db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test');
    INSERT INTO nodes(id,rig_id,logical_id) VALUES ('a','rig','worker');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','${seat}','%1');
    INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga','a',1,'g1','fresh');
    INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','${seat}','running');`);
  const guard = composeSeatDeliveryGuard(db, name => resolveGuardTarget(db, name));
  const tmux = new TmuxAdapter(() => Promise.resolve("")); tmux.deliveryGuard = guard;
  vi.spyOn(tmux, "probeSession").mockResolvedValue({ state: "present" });
  vi.spyOn(tmux, "getPaneCommand").mockResolvedValue("bash");
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),
    seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), tmuxAdapter: tmux,
    rigRepo: new RigRepository(new SqliteRigRepositoryRecords(db)), sessionRecords: new SqliteSessionRecords(db), sleep: () => Promise.resolve() });
  const repo = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock, validateRig: () => true, transport, loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
  const outbox = new OutboxHandler(db);
  let injected = false;
  if (failAt === "throw-before-paste") {
    // The first send's guard read throws, before any write: the store vanished while the transport resolved the occupant.
    let armed = false;
    const send = transport.send.bind(transport);
    vi.spyOn(transport, "send").mockImplementation((...args) => { armed = true; return send(...args); });
    const target = guard.target.bind(guard);
    vi.spyOn(guard, "target").mockImplementation((name) => {
      if (armed) { armed = false; injected = true; throw new Error("seat store vanished (injected)"); }
      return target(name);
    });
  }
  repo.attachOutbox(outbox, testOutboxPorts(db).seatDirectory);

  const pastes: string[] = [];
  vi.spyOn(tmux, "sendMessage").mockImplementation((_s, text) => {
    if (failAt === "paste") return Promise.resolve({ ok: false, code: "unknown", message: "paste refused" });
    pastes.push(text);
    return Promise.resolve({ ok: true });
  });
  vi.spyOn(tmux, "submitInput").mockImplementation(() => {
    if (failAt === "throw-after-paste") return Promise.reject(new Error("terminal server vanished (injected)"));
    return Promise.resolve(failAt === "enter" ? { ok: false, code: "enter_refused", message: "enter refused" } : { ok: true });
  });

  // A handoff: the ladder examines only handed-off batons (queue-wake-ladder.ts, pendingHandedOffWakeCandidates).
  const source = await repo.create({ sourceSession: "sender@test", destinationSession: "relay@test", body: "do the work", nudge: false });
  const { created: item } = await repo.handoff({ qitemId: source.qitemId, fromSession: "relay@test", toSession: seat });
  if (failAt === "throw-before-paste") {
    // The transport answers a throw before any write with a typed refusal (guard_unavailable); the drain releases the row,
    // unsettled, exactly as at base. No nudge result is recorded, so nothing marks it delivered or unconfirmed.
    await vi.waitFor(() => { expect(injected).toBe(true); });
    await vi.waitFor(() => { expect(must(outbox.getById(`wake-intent-${item.qitemId}`)).deliveryState).toBe("pending"); });
    const pastesAfterWake = pastes.length;
    const firstResult = must(repo.getById(item.qitemId)).lastNudgeResult;
    return { wakeRow: outbox.getById(`wake-intent-${item.qitemId}`), firstResult, ladderMode: null, pastesAfterWake, pastes: pastes.length, tick: null };
  }
  await vi.waitFor(() => { expect(must(repo.getById(item.qitemId)).lastNudgeResult).toMatch(/^(failed|indeterminate):/); });
  const wakeRow = outbox.getById(`wake-intent-${item.qitemId}`);
  const firstResult = must(repo.getById(item.qitemId)).lastNudgeResult;
  const pastesAfterWake = pastes.length;

  // The retry's tmux works: any second paste it is allowed to make is counted.
  vi.spyOn(tmux, "sendMessage").mockImplementation((_s, text) => { pastes.push(text); return Promise.resolve({ ok: true }); });
  vi.spyOn(tmux, "submitInput").mockResolvedValue({ ok: true });
  // A real ladder tick, well past the retry interval, with the ladder's own default attemptWake (maybeNudge).
  const tick = await runWakeLadderTick({ db, queueRepo: repo, clock: queueClock(new Date(Date.now() + 6 * 3600_000)), log: () => { return; } });
  return { wakeRow, firstResult, ladderMode: classifyWakeResult(firstResult), pastesAfterWake, pastes: pastes.length, tick };
}

const NAMED = "timeout-watch@test";

describe("43k2.54 (F422): a wake that failed outright is retried, whatever the seat is called", () => {
  it("a failed paste to a seat named with 'timeout' is recorded failed and retried by a real wake-ladder tick", async () => {
    const r = await wakeThenLadderRetry("paste", NAMED);
    expect(r.pastesAfterWake).toBe(0);
    expect(r.firstResult).toMatch(/^failed:/);
    expect(r.wakeRow).toMatchObject({ deliveryState: "failed", ackEvidence: "send_failed" });
    expect(r.ladderMode).toBe("failed");
    expect(r.tick).toMatchObject({ actions: [{ action: "retry" }] });
    expect(r.pastes).toBe(1);
  });

  it("control: the same failure to an ordinarily named seat is retried", async () => {
    const r = await wakeThenLadderRetry("paste", "worker@test");
    expect(r.firstResult).toMatch(/^failed:/);
    expect(r.tick).toMatchObject({ actions: [{ action: "retry" }] });
    expect(r.pastes).toBe(1);
  });

  it("control: a seat named with 'timeout' whose Enter failed is still unconfirmed and not pasted twice", async () => {
    const r = await wakeThenLadderRetry("enter", NAMED);
    expect(r.firstResult).toMatch(/^indeterminate:/);
    expect(r.ladderMode).toBe("unconfirmed");
    expect(r.pastes).toBe(1);
  });

  it("a native wake's tmux fallback that failed outright is undelivered, not unconfirmed, when the error names the seat", () => {
    const res = { ok: false, sessionName: NAMED, sent: false, reason: "send_failed", outcome: "failed", error: `Failed to send text to '${NAMED}': paste refused` };
    const outcome = nativeFallbackOutcome(res, { path: "tmux", evidence: "send_failed", detail: "send_failed" });
    expect(outcome).toMatchObject({ state: "failed", undelivered: true, unconfirmed: false });
    expect(outcome.nudgeResult).toMatch(/^failed:/);
  });

  it("control: a fallback the transport reports as not confirmed (delivery_outcome_unknown) stays unconfirmed", () => {
    const res = { ok: false, sessionName: "worker@test", reason: "delivery_outcome_unknown", error: "Delivery to 'worker@test' is not confirmed: no reply" };
    const outcome = nativeFallbackOutcome(res, { path: "hc", evidence: "outcome_unknown" });
    expect(outcome).toMatchObject({ state: "indeterminate", undelivered: false, unconfirmed: true });
  });

  it("a send that THROWS after the paste landed is typed delivery_outcome_unknown by the transport, and a real wake-ladder tick does not paste it again", async () => {
    const r = await wakeThenLadderRetry("throw-after-paste", "worker@test");
    expect(r.pastesAfterWake).toBe(1);
    expect(r.firstResult).toBe("indeterminate:The delivery target became unavailable after the attempt began; input may have landed.");
    expect(r.ladderMode).toBe("unconfirmed");
    expect(r.pastes).toBe(1);
  });

  it("a send that THROWS before any paste is a typed refusal: the wake row is released, unsettled, never marked unconfirmed", async () => {
    const r = await wakeThenLadderRetry("throw-before-paste", "worker@test");
    expect(r.pastesAfterWake).toBe(0);
    expect(r.firstResult).toBeNull();
    expect(must(r.wakeRow).deliveryState).toBe("pending");
    expect(must(r.wakeRow).ackEvidence).toBeNull();
  });
});
