import { clockFromDate } from "./helpers/clock-from-date.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { targetNodeAtAdmission } from "../src/domain/seat-messaging/target-node.js";
// OF-285: a Claude seat that holds a socket line. On eztrack (2026-11-09/10) 13 of 324 messages went 2-3 times: Claude queues a socket line while a
// dialog is open (5 messages) or a tool call runs (7 messages, Bash calls of 3-14 min; 92046c2b: 08:08:35-08:22:15), and takes it at the next input
// point. Each pump repeat (backoff 2, then 5 min) queued one more copy, and the gate recorded the first and blocked the rest ("duplicate suppressed").
// This runs that through the real pump, the real wiring (RuntimeSeatPorts), the real store and the real hook ingest (AgentActivityStore). Only the
// Claude socket (a recorder) and the core (a terminal that answers for the seat's own name) are fakes.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { hcTerminalName } from "../src/adapters/hc-host.js";
import { HookSeenStore, seatGateFolder, seatGateRoot } from "../src/adapters/hook-seen-store.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import type { NativeEndpointRow } from "../src/domain/claude-native-inbox.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import { instantOf } from "../src/domain/time-values.js";
import { SeatMessagingHealthSource } from "../src/domain/seat-messaging/message-health.js";
import { MessageStore } from "../src/adapters/sqlite-outbox-entries.js";
import { messageId } from "../src/domain/seat-messaging/ports.js";
import { RuntimeSeatPorts } from "../src/adapters/runtime-seat-ports.js";
import { piSeatRunner } from "../src/adapters/runner-seat-files.js";
import { mkdirSync, writeFileSync } from "node:fs";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { type NodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const MIN = 60_000;
const T0 = Date.parse("2026-11-10T08:07:12.000Z");
const SEAT = "exec-cos@eztrack";
const ID = messageId("92046c2b");

describe("a Claude seat that holds a socket line through one long tool call or an open question (OF-285)", () => {
  let db: Database.Database;
  let home: string;
  let now: number;
  /** The wall clock at accept: the store stamps `accepted_at` with it, and health measures a message's age from there. */
  let wall0: number;
  let store: MessageStore;
  let pump: MessagePump;
  let activity: AgentActivityStore;
  let nodeId: NodeId;
  let ports: RuntimeSeatPorts;
  /** Every line written to Claude's socket: what the seat queues, copy by copy. */
  let writes: string[];
  let terminalReads: string[];
  let hcStatus: string;
  let hcUnreadable: boolean;
  let fixtureClient: { call: <T>(method: string, params?: { terminal?: string }) => Promise<T> };

  beforeEach(() => {
    db = createDb(); migrate(db, ALL_MIGRATIONS);
    home = mkdtempSync(join(process.env["TMPDIR"] ?? tmpdir(), "claude-repeat-"));
    now = T0; writes = []; terminalReads = []; hcStatus = "working"; hcUnreadable = false;
    const rigs = new RigRepository(new SqliteRigRepositoryRecords(db));
    const node = rigs.addNode(rigs.createRig("eztrack").id, mintLogicalId("exec-cos"), { role: "worker", runtime: "claude-code" });
    nodeId = node.id;
    const sessions = new SessionRegistry(new SqliteSessionRecords(db));
    forceSessionStatus(sessions, sessions.registerSession(node.id, mintSessionName(SEAT)).id, "running");
    seedSeatBinding(sessions, node.id, { attachmentType: "hc", tmuxSession: SEAT });
    const gateDir = join(seatGateRoot(home), seatGateFolder(SEAT));
    mkdirSync(gateDir, { recursive: true });
    writeFileSync(join(gateDir, "gate.json"), JSON.stringify({ version: 1 }));
    activity = new AgentActivityStore({ sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus: new EventBus(new SqliteRigEventLog(db)), clock: c5ClockFromDate(() => new Date(now)) });
    store = new MessageStore(db);
    const foreground = { pid: 1, name: "claude", argv: ["claude"], cwd: "/w" };
    fixtureClient = {
      call: <T,>(method: string, params?: { terminal?: string }): Promise<T> => {
        terminalReads.push(`${method}:${params?.terminal ?? "undefined"}`);
        if (hcUnreadable) return Promise.reject(new Error("terminal unreadable"));
        if (params?.terminal !== hcTerminalName(SEAT) && params?.terminal !== "t1") return Promise.reject(new Error(`no such terminal: ${params?.terminal ?? "undefined"}`));
        return Promise.resolve((method === "terminal.get" ? { address: "t1", state: "live", status: { state: hcStatus }, foreground } : { text: "❯ \n──────────────\n" }) as T);
      },
    };
    ports = new RuntimeSeatPorts({ eventLog: new SqliteRigEventLog(db), piRunner: piSeatRunner,
      db, rows: store, hookStore: new HookSeenStore(seatGateRoot(home), systemClock), stateRoots: { pi: join(home, "pi") },
      client: fixtureClient,
      guard: { target: () => ({ nodeId, session: SEAT, occupant: null, pane: "t1" }), targetOfNode: () => ({ nodeId, session: SEAT, occupant: null, pane: "t1" }), terminalAddressIsUnique: () => true, operation: (_n, fn) => fn(), outsideLifecycle: (_seat, fn) => fn(() => true) }, input: { submitText: () => Promise.resolve({ ok: true }), sendKeys: () => Promise.resolve({ ok: true }) },
      inbox: () => ({
        eligibility: () => Promise.resolve({ ok: true as const, nodeId, endpoint: { socketPath: "/s" } as NativeEndpointRow }),
        writeToSeat: (_e, _sender, text) => { writes.push(text); return Promise.resolve("all" as const); },
        transcriptOf: () => null,
      }),
      fileIncludes: () => Promise.resolve(false), rolloutOf: () => null, rolloutOfThread: () => ({ kind: "absent" as const }), clock: { now: () => instantOf(new Date(now)) },
    });
    pump = new MessagePump({
      store, ports, directory: stubOf<ConstructorParameters<typeof MessagePump>[0]["directory"]>({ fate: () => ({ kind: "live", occupantGeneration: store.headOf(SEAT)?.occupantGeneration ?? null }) }), held: { status: () => "held" },
      senders: { returnToSender: () => Promise.resolve({ kind: "no_return_path", reason: "none" }) }, clock: { now: () => instantOf(new Date(now)) }, log: () => undefined,
      sleep: nodeSleep,
      timers: nodeTimerPort,
    });
    wall0 = Date.now();
    store.accept({ messageClass: "content", id: ID, seat: SEAT, sender: "build-ux@eztrack", body: "CoS: stop the guard run" }, targetNodeAtAdmission(testOutboxPorts(db).seatDirectory, SEAT));
  });
  afterEach(() => { db.close(); rmSync(home, { recursive: true, force: true }); });

  const hook = (hookEvent: string, subtype: string | null = null) => {
    const result = activity.recordHookEvent({ runtime: "claude-code", sessionName: SEAT, nodeId: nodeId, hookEvent, subtype, occurredAt: new Date(now).toISOString() });
    expect(result.ok).toBe(true);
  };
  /** Claude takes the queued line: the relay's hook records it, as the gate does for a line that landed. */
  const gateRecords = () => { new HookSeenStore(seatGateRoot(home), systemClock).markReceived(SEAT, { id: ID, nonce: must(store.nonceOf(ID)) }); };
  /** The pump's own clock, a pass every 15 s (its pause recheck) for `ms`. */
  const run = async (ms: number) => { for (const end = now + ms; now < end;) { now += 15_000; await pump.tick(); } };
  const health = () => new SeatMessagingHealthSource(store, ports, clockFromDate(() => new Date(wall0 + (now - T0)))).coverage().flatMap((row) => ("reason" in row ? [row.reason] : []));

  it("reports and records an absent terminal in the fixture client", async () => {
    await expect(fixtureClient.call("terminal.read")).rejects.toThrow("no such terminal: undefined");
    expect(terminalReads).toEqual(["terminal.read:undefined"]);
  });

  it("a 14 min Bash call: one write, the attempt count stays 1, and the line is recorded when the call ends", async () => {
    hook("PreToolUse", "Bash");
    await pump.tick();
    expect(writes).toHaveLength(1);
    await run(13 * MIN);                                          // past the 2 min and the 5 min backoffs
    expect(writes, "the pane/queue saw the line once").toHaveLength(1);
    expect(store.headOf(SEAT)).toMatchObject({ attempts: 1, pauseReason: "busy" });
    expect(store.lastSocketWriteMs(ID), "a held repeat does not move the write time").toBe(T0);
    // Downstream: rig health says nothing until the message is 15 min old, then counts one attempt and names the pause.
    expect(health()).toEqual([]);
    await run(3 * MIN);
    expect(health()).toEqual([expect.stringContaining("1 attempt(s), paused: busy")]);
    // 08:22:15: the Bash call ends; Claude takes the queued line and the relay records it.
    hook("PostToolUse", "Bash"); gateRecords();
    await run(30_000);
    expect(store.outcomeOf(ID)).toBe("received");
    expect(writes).toHaveLength(1);
    // The extra reads: one hc terminal.get per held visit (never for the seat's first write or a seat that is not held), all for the seat's own terminal.
    expect(terminalReads.length).toBeGreaterThan(0);
    expect(new Set(terminalReads)).toEqual(new Set(["terminal.get:t1"]));
  });

  it("an open question: one write; the repeat goes only if the question closed and the line was still not recorded", async () => {
    hook("PermissionRequest", "AskUserQuestion");
    await pump.tick();
    hcStatus = "blocked";
    await run(20 * MIN);
    expect(writes).toHaveLength(1);
    expect(store.headOf(SEAT)).toMatchObject({ attempts: 1, pauseReason: "busy" });
    // The question is answered (PostToolUse of AskUserQuestion) but the first line was lost: the seat passed an input point, so the repeat goes.
    hook("PostToolUse", "AskUserQuestion"); hcStatus = "working";
    await run(30_000);
    expect(writes).toHaveLength(2);
    expect(store.headOf(SEAT)?.attempts).toBe(2);
  });

  it("pauses a node-addressed socket retry if its pinned terminal cannot be read", async () => {
    hook("PreToolUse", "Bash");
    await pump.tick();
    expect(writes).toHaveLength(1);
    hcUnreadable = true;
    await run(3 * MIN);
    expect(writes).toHaveLength(1);
    expect(store.headOf(SEAT)).toMatchObject({ attempts: 1, pauseReason: "target_ambiguous" });
  });

  it("a seat that passed an input point and recorded nothing gets the repeat at its next pass", async () => {
    hook("PreToolUse", "Bash");
    await pump.tick();
    await run(3 * MIN);
    expect(writes).toHaveLength(1);
    hook("PostToolUse", "Bash");
    await run(15_000);
    expect(writes).toHaveLength(2);
  });
});
