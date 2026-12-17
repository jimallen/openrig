import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { queueClock } from "./helpers/queue-clock.js";
import { clockFrom } from "./helpers/clock-from.js";
// workspaces-vyp3: a wake whose Enter failed must not be re-pasted by an overdue boot sweep.
// Real queue, transport and outbox use a private in-memory database and fake tmux; healthy boot is the control.
// The separate hkrk-wake-submit-failed suite covers the wake ladder and failed-paste retry.
import { systemClock } from "../src/adapters/system-clock.js";
import { afterEach, expect, it, vi } from "vitest";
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
import { composeRunWakeLadderTick as runWakeLadderTick } from "../src/adapters/sqlite-wake-ladder-composition.js";
import { runWorkflowBootSweep } from "../src/domain/workflow/workflow-boot-sweep.js";
import { instanceStoreOf } from "./helpers/workflow-stores.js";
import { SqliteWatchdogJobs } from "../src/adapters/sqlite-watchdog-jobs.js";
import { must } from "./helpers/must.js";

const open: { close(): void }[] = [];
afterEach(() => { vi.useRealTimers(); for (const db of open.splice(0)) db.close(); vi.restoreAllMocks(); });

async function wakeThenLadderRetry(failAt: "enter" | "paste", bootMode?: "healthy" | "overdue") {
  const db = createDb(); migrate(db, ALL_MIGRATIONS); open.push(db);
  db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test');
    INSERT INTO nodes(id,rig_id,logical_id) VALUES ('a','rig','worker');
    INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','worker@test','%1');
    INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga','a',1,'g1','fresh');
    INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','worker@test','running');`);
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
  repo.attachOutbox(outbox, testOutboxPorts(db).seatDirectory);

  const pastes: string[] = [];
  vi.spyOn(tmux, "sendMessage").mockImplementation((_s, text) => {
    if (failAt === "paste") return Promise.resolve({ ok: false, code: "paste_refused", message: "paste refused" });
    pastes.push(text);
    return Promise.resolve({ ok: true });
  });
  vi.spyOn(tmux, "submitInput").mockImplementation(() =>
    Promise.resolve(failAt === "enter" ? { ok: false, code: "enter_refused", message: "enter refused" } : { ok: true }));

  // A handoff: the ladder examines only handed-off batons (queue-wake-ladder.ts, pendingHandedOffWakeCandidates).
  const source = await repo.create({ sourceSession: "sender@test", destinationSession: "relay@test", body: "do the work", nudge: false });
  const { created: item } = await repo.handoff({ qitemId: source.qitemId, fromSession: "relay@test", toSession: "worker@test" });
  await vi.waitFor(() => { expect(must(repo.getById(item.qitemId)).lastNudgeResult).toMatch(/^(failed|indeterminate):/); });
  const wakeRow = outbox.getById(`wake-intent-${item.qitemId}`);
  const firstResult = must(repo.getById(item.qitemId)).lastNudgeResult;
  const pastesAfterWake = pastes.length;

  // The retry's tmux works: any second paste it is allowed to make is counted.
  vi.spyOn(tmux, "sendMessage").mockImplementation((_s, text) => { pastes.push(text); return Promise.resolve({ ok: true }); });
  vi.spyOn(tmux, "submitInput").mockResolvedValue({ ok: true });
  let sweep: Awaited<ReturnType<typeof runWorkflowBootSweep>> | undefined;
  if (bootMode) {
    const store = instanceStoreOf(db);
    store.create({workflowName:"qa",workflowVersion:"1",createdBySession:"relay@test",initialFrontier:[item.qitemId],currentStepId:"work"});
    if (bootMode === "overdue") { const later = Date.now() + 6 * 3600_000; vi.useFakeTimers({toFake:["Date"]}); vi.setSystemTime(later); }
    sweep = await runWorkflowBootSweep({instanceStore:store,queueRepo:repo,watchdogJobsRepo:new SqliteWatchdogJobs(db, systemClock),clock: clockFrom(() => new Date())});
  }
  const pastesAfterBoot = pastes.length;
  // A real ladder tick, well past the retry interval, with the ladder's own default attemptWake (maybeNudge).
  const tick = await runWakeLadderTick({ db, queueRepo: repo, clock: queueClock(new Date(Date.now() + 6 * 3600_000)), log: () => { return; } });
  const rows = db.prepare("SELECT outbox_id, delivery_state, delivery_path, ack_evidence, ack_detail FROM outbox_entries WHERE body LIKE ? ORDER BY outbox_id").all(`%${item.qitemId}%`);
  if (bootMode === "overdue") vi.useRealTimers();
  return { wakeRow, firstResult, ladderMode: classifyWakeResult(firstResult), pastesAfterWake, pastes: pastes.length, pastesAfterBoot, texts: pastes, tick, sweep, rows };
}

// workspaces-vyp3: the reviewed fixed contract after a real fake-tmux wake and boot sweep.
it("workspaces-vyp3 strict fixed contract: overdue boot sweep does not re-paste", async () => {
 const r = await wakeThenLadderRetry("enter", "overdue"); expect(r.pastesAfterWake).toBe(1); expect(r.wakeRow).toMatchObject({deliveryState:"indeterminate",ackEvidence:"render_unconfirmed",ackDetail:"submit_failed"}); expect(r.sweep?.stuckSurfaced).toBe(1); expect(r.pastesAfterBoot).toBe(1);
});
it("workspaces-vyp3 positive fixture control: healthy boot does not re-paste", async () => {
 const r = await wakeThenLadderRetry("enter", "healthy"); expect(r.pastesAfterWake).toBe(1); expect(r.sweep?.stuckSurfaced).toBe(0); expect(r.pastesAfterBoot).toBe(1);
});
