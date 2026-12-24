import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
// workspaces-1ozn: proactive rig CoS escalation when a Pi runner holds messages behind a hung tool call (pauseReason === "runner_held").
// Pins:
//   1. End-to-end with real MessagePump + MessageStore + RuntimeSeatPorts + SeatGateStore (fake Pi runner) + QueueRepository + rigChiefOfStaff:
//      - under 15 min: 0 escalations;
//      - at 15 min (and 30 min): exactly 1 escalation to the rig CoS naming seat, age, and all held message ids (FIFO order preserved, never bypassed/dropped);
//      - at 60 min (and 90 min): exactly 1 second escalation (total 2) naming updated age and held message ids;
//      - once the tool call ends (gate.seen), held messages settle and deliver in exact FIFO order.
//   2. Domain invariants: only runner_held escalates; exact inclusive bounds; momentary pauseReason=null does not re-notify same head;
//      new head escalates fresh; restart past secondBound files once and deterministic qitemId prevents duplicates; held CoS / no-CoS
//      falls back to human inbox (never tells the held seat itself, never nudges human); teller errors retry without throwing.
//   3. startup.ts wiring pin: production daemon constructs RunnerHeldEscalations with QueueRunnerHeldEscalationTeller + rigChiefOfStaff on a 60s timer.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HookSeenStore, seatGateRoot } from "../src/adapters/hook-seen-store.js";
import { piSeatPaths } from "../src/adapters/pi-runner-protocol.js";
import { piSeatRunner } from "../src/adapters/runner-seat-files.js";
import { RuntimeSeatPorts } from "../src/adapters/runtime-seat-ports.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { splitMarkedBlock } from "../src/adapters/seat-gate-marker.js";
import { SeatGateStore, seatGateLogPath, type GateIntent } from "../src/adapters/seat-gate-store.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { composeQueueRepository, type ComposedQueueRepository } from "../src/adapters/sqlite-queue-ports.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteRigTopologyFacts } from "../src/adapters/sqlite-rig-topology-facts.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { EventBus } from "../src/domain/event-bus.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { rigChiefOfStaff } from "../src/domain/rig-chief-of-staff.js";
import { rigId as mintRigId } from "../src/domain/rig-id.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import type { OpenSeatSummary } from "../src/domain/seat-messaging/message-store.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import {
  RUNNER_HELD_FIRST_ESCALATION_MS,
  RUNNER_HELD_SECOND_ESCALATION_MS,
  RunnerHeldEscalations,
  type RunnerHeldEscalationNote,
} from "../src/domain/seat-messaging/runner-held-escalation.js";
import {
  QueueRunnerHeldEscalationTeller,
  runnerHeldQitemId,
} from "../src/domain/seat-messaging/seat-directory.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
import { instantOf } from "../src/domain/time-values.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const MIN = 60_000;
const T0 = Date.parse("2026-12-07T03:34:00.000Z");
const SEAT = "build-impl@eztrack";
const COS = "exec-cos@eztrack";
const HUMAN = "human@kernel";

interface QueueRowView {
  qitem_id: string;
  destination_session: string;
  source_session: string;
  body: string;
  summary: string | null;
}

function readQueueRows(db: Database.Database): QueueRowView[] {
  return db
    .prepare("SELECT qitem_id, destination_session, source_session, body, summary FROM queue_items ORDER BY rowid")
    .all()
    .map((raw: unknown): QueueRowView => {
      if (
        typeof raw !== "object" || raw === null ||
        !("qitem_id" in raw) || typeof raw.qitem_id !== "string" ||
        !("destination_session" in raw) || typeof raw.destination_session !== "string" ||
        !("source_session" in raw) || typeof raw.source_session !== "string" ||
        !("body" in raw) || typeof raw.body !== "string" ||
        !("summary" in raw) || (raw.summary !== null && typeof raw.summary !== "string")
      ) {
        throw new Error("unexpected queue_items row shape");
      }
      return {
        qitem_id: raw.qitem_id,
        destination_session: raw.destination_session,
        source_session: raw.source_session,
        body: raw.body,
        summary: raw.summary,
      };
    });
}

describe("workspaces-1ozn: proactive rig CoS escalation for runner_held hung tool calls", () => {
  let db: Database.Database;
  let home: string;
  let now: number;
  let store: MessageStore;
  let pump: MessagePump;
  let queue: ComposedQueueRepository;
  let gate: SeatGateStore;
  let typed: string[];
  let openIntents: GateIntent[];
  let woken: string[];

  beforeEach(() => {
    db = createDb();
    migrate(db, ALL_MIGRATIONS);
    home = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "runner-held-esc-"));
    now = T0;
    typed = [];
    openIntents = [];
    woken = [];

    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const rig = rigs.createRig("eztrack");
    const cosNode = rigs.addNode(rig.id, mintLogicalId("exec.cos"), { role: "chief-of-staff", runtime: "claude-code" });
    const workerNode = rigs.addNode(rig.id, mintLogicalId("build.impl"), { role: "worker", runtime: "pi" });
    const sessions = new SessionRegistry(new SqliteSessionRecords(db));
    seedSeatBinding(sessions, cosNode.id, { attachmentType: "tmux", tmuxSession: COS });
    seedSeatBinding(sessions, workerNode.id, { attachmentType: "hc", tmuxSession: SEAT });
    db.prepare("INSERT INTO sessions(id, node_id, session_name, status) VALUES ('s-cos', ?, ?, 'running')").run(cosNode.id, COS);
    db.prepare("INSERT INTO sessions(id, node_id, session_name, status) VALUES ('s-worker', ?, ?, 'running')").run(workerNode.id, SEAT);

    const piRoot = join(home, "pi");
    const paths = piSeatPaths(piRoot, SEAT);
    mkdirSync(paths.seatRoot, { recursive: true });
    writeFileSync(
      paths.runnerStatePath,
      JSON.stringify({ ready: true, launchId: "l1", updatedAt: new Date(T0).toISOString(), seatGate: 1 }),
    );
    gate = SeatGateStore.open(seatGateLogPath(paths.seatRoot), systemClock);
    store = new MessageStore(db);

    const foreground = {
      pid: 1,
      name: "node",
      argv: ["node", "/lib/daemon/dist/adapters/pi-runner.js", "--session-name", SEAT, "--launch-id", "l1", "--no-approve"],
      cwd: "/w",
    };
    const terminalGetResult = { address: "t1", state: "live", status: { state: "working" }, foreground };
    const terminalCaptureResult = { text: "[pi-runner] READY\n" };
    const ports = new RuntimeSeatPorts({
      eventLog: new SqliteRigEventLog(db),
      piRunner: piSeatRunner,
      db,
      rows: store,
      hookStore: new HookSeenStore(seatGateRoot(home), systemClock),
      stateRoots: { pi: piRoot },
      clock: systemClock,
      client: {
        call: <T,>(method: string): Promise<T> =>
          Promise.resolve((method === "terminal.get" ? terminalGetResult : terminalCaptureResult) as T),
      },
      guard: {
        target: () => ({ nodeId: workerNode.id, session: SEAT, occupant: null, pane: "t1" }),
        targetOfNode: () => ({ nodeId: workerNode.id, session: SEAT, occupant: null, pane: "t1" }),
        terminalAddressIsUnique: () => true,
        operation: (_n, fn) => fn(),
      },
      input: {
        submitText: (_s: string, text: string) => {
          typed.push(text);
          const { text: body, markers } = splitMarkedBlock(text);
          const intent = gate.admit(markers, body, null);
          if (intent !== null) openIntents.push(intent);
          return Promise.resolve({ ok: true as const });
        },
        sendKeys: () => Promise.resolve({ ok: true as const }),
      },
      inbox: () => ({
        eligibility: () => Promise.resolve({ ok: false, reason: "x" }),
        writeToSeat: () => Promise.resolve("none"),
        transcriptOf: () => null,
      }),
      fileIncludes: () => Promise.resolve(false),
      rolloutOf: () => null, rolloutOfThread: () => ({ kind: "absent" as const }),
    });
    pump = new MessagePump({
      store,
      ports,
      directory: stubOf<ConstructorParameters<typeof MessagePump>[0]["directory"]>({
        fate: () => ({ kind: "live", occupantGeneration: null }),
      }),
      held: { status: () => "held" },
      senders: { returnToSender: () => Promise.resolve({ kind: "no_return_path", reason: "none" }) },
      clock: { now: () => instantOf(new Date(now)) },
      log: () => undefined,
      sleep: nodeSleep,
      timers: nodeTimerPort,
    });
    queue = composeQueueRepository(db, new EventBus(new SqliteRigEventLog(db)), { clock: systemClock, monotonicClock: nodeMonotonicClock,
      validateRig: (s: string) => s.endsWith("@eztrack") || s === HUMAN,
      transport: {
        send: (session: string) => {
          woken.push(session);
          return Promise.resolve({ ok: true, verified: true });
        },
      },
    });
  });

  afterEach(() => {
    db.close();
    rmSync(home, { recursive: true, force: true });
  });

  it("fake Pi runner holding messages behind a hung tool call produces zero escalations under 15 min, exactly one CoS escalation at 15 min naming seat, age and all held message ids, one re-notification at 60 min, and delivers all held messages in FIFO order once the tool call completes", async () => {
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const ezRig = must(rigs.listRigs().find((r) => r.name === "eztrack"));
    const topology = new SqliteRigTopologyFacts(db);
    const escalations = new RunnerHeldEscalations({
      store,
      teller: new QueueRunnerHeldEscalationTeller(queue),
      seatRef: (seat) => (seat === SEAT ? { rigId: ezRig.id, logicalId: mintLogicalId("build.impl") } : null),
      chiefOfStaff: (rigId) => rigChiefOfStaff(topology, rigId),
      human: HUMAN,
      clock: { now: () => instantOf(new Date(now)) },
      log: () => undefined,
    });

    const target = targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, SEAT);
    store.accept({ messageClass: "content", id: messageId("m-cos-warn"), seat: SEAT, sender: COS, body: "CoS warning: stop hung command" }, target);
    store.accept({ messageClass: "content", id: messageId("m-followup"), seat: SEAT, sender: "verify-qa@eztrack", body: "Follow-up review note" }, target);
    // Pin accepted timestamps to T0 so age math is deterministic.
    db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = ?").run(new Date(T0).toISOString(), "m-cos-warn");
    db.prepare("UPDATE outbox_entries SET ts_dispatched = ? WHERE outbox_id = ?").run(new Date(T0 + 30_000).toISOString(), "m-followup");

    // 1. Initial tick admits m-cos-warn into the fake Pi runner (tool call hung -> no gate.seen).
    await pump.tick();
    expect(typed).toHaveLength(1);
    expect(openIntents).toHaveLength(1);

    // 2. Advance under the 15-min bound: pump records pauseReason="runner_held", never bypasses/reorders/drops, 0 escalations.
    for (let elapsed = 2 * MIN; elapsed <= 14 * MIN; elapsed += 2 * MIN) {
      now = T0 + elapsed;
      await pump.tick();
      await escalations.pass();
    }
    expect(store.headOf(SEAT)).toMatchObject({ id: messageId("m-cos-warn"), pauseReason: "runner_held", attempts: 1 });
    expect(store.openMessageIds(SEAT)).toEqual([messageId("m-cos-warn"), messageId("m-followup")]);
    expect(typed).toHaveLength(1);
    expect(readQueueRows(db)).toEqual([]);

    // 3. Cross the first bound (15 min): exactly ONE escalation to exec-cos@eztrack naming seat, age, and both held message ids.
    now = T0 + RUNNER_HELD_FIRST_ESCALATION_MS;
    await pump.tick();
    await escalations.pass();
    // Subsequent passes between 15 min and 59 min must NOT re-escalate.
    now = T0 + 30 * MIN;
    await escalations.pass();
    now = T0 + 59 * MIN;
    await escalations.pass();

    const afterFirst = readQueueRows(db);
    expect(afterFirst).toHaveLength(1);
    expect(afterFirst[0]).toMatchObject({
      qitem_id: runnerHeldQitemId("m-cos-warn", 1, COS),
      destination_session: COS,
      source_session: "daemon@kernel",
    });
    expect(must(afterFirst[0]).body).toContain(SEAT);
    expect(must(afterFirst[0]).body).toContain("15 min");
    expect(must(afterFirst[0]).body).toContain("m-cos-warn");
    expect(must(afterFirst[0]).body).toContain("m-followup");
    expect(must(afterFirst[0]).body).toContain(`rig seat stop ${SEAT}`);
    expect(woken).toEqual([COS]);
    // No bypass, drop, or reorder occurred.
    expect(typed).toHaveLength(1);
    expect(store.openMessageIds(SEAT)).toEqual([messageId("m-cos-warn"), messageId("m-followup")]);

    // 4. Cross the second bound (60 min): exactly ONE re-notification (total 2), and no 3rd at 90 min.
    now = T0 + RUNNER_HELD_SECOND_ESCALATION_MS;
    await escalations.pass();
    now = T0 + 90 * MIN;
    await escalations.pass();

    const afterSecond = readQueueRows(db);
    expect(afterSecond).toHaveLength(2);
    expect(afterSecond[1]).toMatchObject({
      qitem_id: runnerHeldQitemId("m-cos-warn", 2, COS),
      destination_session: COS,
      source_session: "daemon@kernel",
    });
    expect(must(afterSecond[1]).body).toContain(SEAT);
    expect(must(afterSecond[1]).body).toContain("60 min");
    expect(must(afterSecond[1]).body).toContain("m-cos-warn");
    expect(must(afterSecond[1]).body).toContain("m-followup");
    expect(woken).toEqual([COS, COS]);

    // 5. Hung tool call finally ends: gate records m-cos-warn seen, then pump delivers m-followup in FIFO order.
    gate.seen(must(openIntents[0]), "message_start");
    now += 20_000;
    await pump.tick();
    expect(store.outcomeOf(messageId("m-cos-warn"))).toBe("received");
    expect(typed).toHaveLength(2);
    expect(typed[1]).toContain("Follow-up review note");
    gate.seen(must(openIntents[1]), "message_start");
    now += 20_000;
    await pump.tick();
    expect(store.outcomeOf(messageId("m-followup"))).toBe("received");
  });

  it("domain invariants: only runner_held escalates, exact bounds, momentary null pause does not re-notify, new head resets, self-CoS/no-CoS falls back to human without nudging, and teller failures retry cleanly", async () => {
    const mkSummary = (over: Partial<OpenSeatSummary> = {}): OpenSeatSummary => ({
      seat: SEAT,
      open: 2,
      farUnboundCount: 0,
      headId: "m-head",
      headAcceptedAt: instantOf(new Date(T0)),
      headAcceptedAtText: new Date(T0).toISOString(),
      oldestAcceptedAt: instantOf(new Date(T0)),
      oldestAcceptedAtText: new Date(T0).toISOString(),
      attempts: 1,
      pauseReason: "runner_held",
      lastRefusal: null,
      state: "attempting",
      ...over,
    });

    let seats: OpenSeatSummary[] = [];
    let openIds: Record<string, ReturnType<typeof messageId>[]> = {
      [SEAT]: [messageId("m-head"), messageId("m-2")],
    };
    const told: RunnerHeldEscalationNote[] = [];
    let clockMs = T0 + RUNNER_HELD_FIRST_ESCALATION_MS;
    let cosResult: ReturnType<typeof rigChiefOfStaff> = {
      ok: true,
      nodeId: mintNodeId("n-cos"),
      logicalId: mintLogicalId("exec.cos"),
      session: COS,
      basis: "declared_role",
    };
    let failing = false;
    const logs: string[] = [];

    const makeEscalations = () =>
      new RunnerHeldEscalations({
        store: {
          openBySeat: () => seats,
          openMessageIds: (s) => openIds[s] ?? [],
        },
        teller: {
          tell: (note) => {
            if (failing) return Promise.reject(new Error("queue temporarily unavailable"));
            told.push(note);
            return Promise.resolve();
          },
        },
        seatRef: (s) => (s === SEAT || s === COS ? { rigId: mintRigId("r-1"), logicalId: mintLogicalId("build.impl") } : null),
        chiefOfStaff: () => cosResult,
        human: HUMAN,
        clock: { now: () => instantOf(new Date(clockMs)) },
        log: (line) => { logs.push(line); },
      });

    // Non-runner_held pauses never escalate here.
    for (const reason of [null, "busy", "blocked", "draft", "seat_stopped", "agent_absent", "long_no_socket", "screen_unreadable", "far_not_gated"]) {
      seats = [mkSummary({ pauseReason: reason })];
      await makeEscalations().pass();
    }
    expect(told).toEqual([]);

    // Exact bound: 1ms under firstBoundMs -> none; at firstBoundMs -> stage 1; 1ms under secondBoundMs -> still 1; at secondBoundMs -> stage 2.
    const esc = makeEscalations();
    seats = [mkSummary()];
    clockMs = T0 + RUNNER_HELD_FIRST_ESCALATION_MS - 1;
    await esc.pass();
    expect(told).toEqual([]);

    clockMs = T0 + RUNNER_HELD_FIRST_ESCALATION_MS;
    await esc.pass();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({
      seat: SEAT,
      destination: COS,
      toHuman: false,
      headId: "m-head",
      heldMessageIds: ["m-head", "m-2"],
      heldCount: 2,
      ageMinutes: 15,
      stage: 1,
    });

    // Momentary pauseReason=null (attempt in flight) does NOT re-escalate when runner_held returns for same head.
    seats = [mkSummary({ pauseReason: null })];
    await esc.pass();
    seats = [mkSummary()];
    clockMs = T0 + RUNNER_HELD_SECOND_ESCALATION_MS - 1;
    await esc.pass();
    expect(told).toHaveLength(1);

    // At second bound -> stage 2.
    clockMs = T0 + RUNNER_HELD_SECOND_ESCALATION_MS;
    await esc.pass();
    expect(told).toHaveLength(2);
    expect(told[1]).toMatchObject({ stage: 2, ageMinutes: 60, destination: COS });

    // New head starts fresh at stage 1.
    seats = [mkSummary({ headId: "m-next" })];
    openIds = { [SEAT]: [messageId("m-next")] };
    clockMs = T0 + RUNNER_HELD_FIRST_ESCALATION_MS;
    await esc.pass();
    expect(told).toHaveLength(3);
    expect(told[2]).toMatchObject({ headId: "m-next", stage: 1, heldMessageIds: ["m-next"] });

    // Daemon restart arriving already past secondBoundMs files ONE stage-2 notice (not stage 1 + stage 2).
    told.length = 0;
    const afterRestart = makeEscalations();
    clockMs = T0 + 95 * MIN;
    await afterRestart.pass();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ stage: 2, ageMinutes: 95 });

    // Held seat IS the rig CoS -> escalates to human fallback, never to itself.
    told.length = 0;
    seats = [mkSummary({ seat: COS, headId: "m-cos-hung" })];
    openIds = { [COS]: [messageId("m-cos-hung")] };
    clockMs = T0 + RUNNER_HELD_FIRST_ESCALATION_MS;
    await makeEscalations().pass();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ seat: COS, destination: HUMAN, toHuman: true });

    // No CoS resolved -> escalates to human fallback.
    told.length = 0;
    cosResult = { ok: false, reason: "no_delegates_to_root" };
    seats = [mkSummary({ seat: SEAT, headId: "m-nocos" })];
    openIds = { [SEAT]: [messageId("m-nocos")] };
    await makeEscalations().pass();
    expect(told).toHaveLength(1);
    expect(told[0]).toMatchObject({ seat: SEAT, destination: HUMAN, toHuman: true });

    // Teller failure is logged and retried on the next pass without throwing.
    told.length = 0;
    const retryEsc = makeEscalations();
    failing = true;
    await expect(retryEsc.pass()).resolves.toBeUndefined();
    expect(told).toEqual([]);
    expect(logs.some((l) => l.includes("queue temporarily unavailable"))).toBe(true);
    failing = false;
    await retryEsc.pass();
    expect(told).toHaveLength(1);

    // Human inbox item explicitly sets nudge: false; deterministic qitemId prevents duplicates across restarts.
    const createInputs: Parameters<QueueRepository["create"]>[0][] = [];
    const spyingQueue: Pick<QueueRepository, "create"> = {
      create: (input) => {
        createInputs.push(input);
        return queue.create(input);
      },
    };
    const teller = new QueueRunnerHeldEscalationTeller(spyingQueue);
    woken.length = 0;
    const humanNote = must(told[0]);
    await teller.tell(humanNote);
    await teller.tell(humanNote);
    expect(createInputs[0]?.nudge).toBe(false);
    expect(readQueueRows(db)).toHaveLength(1);
    expect(woken).toEqual([]);
  });

  it("startup.ts wiring pin: constructs RunnerHeldEscalations over seatMessages, QueueRunnerHeldEscalationTeller, and rigChiefOfStaff on a 60s timer", () => {
    const src = readFileSync(fileURLToPath(new URL("../src/startup.ts", import.meta.url)), "utf-8");
    expect(src).toMatch(/new RunnerHeldEscalations\(\{[\s\S]*?store:\s*seatMessages[\s\S]*?teller:\s*new QueueRunnerHeldEscalationTeller\(queueRepoInstance\)[\s\S]*?rigChiefOfStaff\(rigTopologyFacts,/);
    expect(src).toMatch(/setInterval\(\(\) => \{\s*runnerHeldEscalations\.pass\(\)\.catch\(/);
  });
});
