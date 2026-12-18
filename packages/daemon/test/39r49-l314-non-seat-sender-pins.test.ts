import { requirePresent } from "./helpers/require-present.js";
// 39r49 L314 (workspaces-utzs F1/F2 fix): three pins for non-seat sender attribution that no test reached.
//  - V10: a far send replayed under its deliveryId is the same message when both senders are non-seat attributions (routes/messages.ts send-far).
//  - V11: an unsafe envelope label falls back to the configured operator label, not the OS user (reply-path.ts restampLocalSpoofedEnvelope).
//  - V16: a label equal to a seat's logical id is a known seat, so it is never shown as a shell name (session-transport.ts isKnownSeat).
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type Database from "better-sqlite3";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { MessageStore, OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import type { HostRegistryLoadResult } from "../src/domain/hosts/hosts-registry-reader.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { FarDaemons, FarSeatDirectory, withFarSeats } from "../src/domain/seat-messaging/far-daemon.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { PumpHandOff } from "../src/domain/seat-messaging/hand-off.js";
import { MessagePump } from "../src/domain/seat-messaging/message-pump.js";
import { nodeSleep, nodeTimerPort } from "../src/adapters/node-timer.js";
import type { LastHop, SeatGate } from "../src/domain/seat-messaging/ports.js";
import { NO_SEAT_MESSAGING_PORTS, type SeatMessagingPorts } from "../src/domain/seat-messaging/pump-ports.js";
import { restampLocalSpoofedEnvelope } from "../src/domain/seat-messaging/reply-path.js";
import { messageRoutes } from "../src/routes/messages.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { setContextValue } from "./helpers/context.js";
import { DbSeatDirectory } from "../src/adapters/sqlite-seat-directory-repository.js";
import { wrapPaneEnvelope } from "../src/lib/pane-envelope.js";
import { HttpRemoteDaemonClient } from "../src/adapters/remote-daemon-http.js";
import { qitemId as mintQitemId } from "../src/domain/qitem-id.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment, testHostRegistryPath } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { gateRecordAt } from "./helpers/gate-record.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { NO_CREDENTIAL_FILES } from "./helpers/credential-files.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";

const FAR_SEAT = "dev@far";
const NEAR = "near-host";
const FAST = { tickMs: 5, pauseRecheckMs: 5, backoffMs: [1, 1, 1] };

const cleanups: (() => void)[] = [];
afterEach(() => { while (cleanups.length > 0) requirePresent(cleanups.pop())(); });

const post = (app: Hono, path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.fetch(new Request(`http://far${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }));
const rowOf = (db: Database.Database, id: string) => db.prepare("SELECT * FROM outbox_entries WHERE outbox_id = ?").get(id) as Record<string, unknown> | undefined;

interface Side { db: Database.Database; app: Hono; pump: MessagePump }

/** One daemon, built as cross-host-messages.test.ts builds it: the real route, the real transport, the real pump; the far seat's gate and hop are stubs. */
function side(opts: { gated: boolean; far?: FarDaemons }): Side {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const rig = rigRepo.createRig("far");
  const node = rigRepo.addNode(rig.id, mintLogicalId("dev"), { role: "worker", runtime: "claude-code" });
  forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(node.id, mintSessionName(FAR_SEAT)).id, "running");
  seedSeatBinding(sessionRegistry, node.id, { attachmentType: "tmux", tmuxSession: FAR_SEAT, tmuxPane: "%1" });
  const seen: Set<string> = new Set();
  const gate: SeatGate = { version: 1, lookup: (_seat, id) => Promise.resolve((seen.has(id) ? { kind: "seen", record: gateRecordAt(id, "2026-11-01T00:00:00.000Z") } : { kind: "not_seen" })) };
  const hop: LastHop = { attempt: (m) => { seen.add(m.ids[0]); return Promise.resolve({ kind: "sent" }); } };
  const store = new MessageStore(db);
  const own: SeatMessagingPorts = opts.gated ? { gateFor: () => gate, hopFor: () => hop } : NO_SEAT_MESSAGING_PORTS;
  const ports = opts.far ? withFarSeats(own, opts.far, (id) => store.senderOf(id), systemClock) : own;
  const inner = new DbSeatDirectory(db, new SqliteSessionRecords(db));
  const pump = new MessagePump({
    store, ports, directory: opts.far ? new FarSeatDirectory(inner) : inner, held: { status: () => "held" },
    senders: { returnToSender: () => Promise.resolve({ kind: "returned", qitemId: mintQitemId("q") }) }, clock: systemClock, timing: FAST,
    sleep: nodeSleep,
    timers: nodeTimerPort,
  });
  const tmuxAdapter = tmuxStub({
    hasSession: () => Promise.resolve(true), probeSession: () => Promise.resolve({ state: "present" as const }), capturePaneContent: () => Promise.resolve("idle\n❯ "),
    listSessions: () => Promise.resolve([]), listWindows: () => Promise.resolve([]), listPanes: () => Promise.resolve([]), getPanePid: () => Promise.resolve(null), getPaneCommand: () => Promise.resolve(null),
    sendText: () => Promise.reject(new Error("no write outside the pump")), sendKeys: () => Promise.reject(new Error("no write outside the pump")),
  });
  tmuxAdapter.messageHandOff = new PumpHandOff(store, pump, ports);
  const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), rigRepo, sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter, sleep: () => Promise.resolve(undefined) });
  const app = new Hono();
  app.use("*", async (c, next) => { setContextValue(c, "sessionTransport", transport); setContextValue(c, "outboxHandler", new OutboxHandler(db)); await next(); });
  app.use("*", createMiddleware<{ Variables: { seatMessages: MessageStore } }>(async (c, next) => { c.set("seatMessages", store); await next(); }));
  app.route("/api/messages", messageRoutes({ far: opts.far }));
  cleanups.push(() => db.close());
  return { db, app, pump };
}

describe("39r49 L314 V10: a far replay under one deliveryId from a non-seat sender", () => {
  const registry: HostRegistryLoadResult = { ok: true, registry: { hosts: [{ id: "sparky", transport: "http", url: "http://far:1" }] } };

  it.each([
    ["a legacy 'unknown' sender", "unknown"],
    ["a shell attribution from another OS user", "shell:former-user:on:near-host"],
  ])("is the same message when the stored sender was %s, and answers its state instead of delivery_identity_conflict", async (_what, storedSender) => {
    const farSide = side({ gated: true });
    farSide.pump.start();
    const far = new FarDaemons({
      hostRegistryPath: testHostRegistryPath, credentialFiles: NO_CREDENTIAL_FILES, selfHost: () => NEAR, loadRegistry: () => registry, capabilityTtlMs: 0, clock: nodeMonotonicClock,
      remoteDaemons: new HttpRemoteDaemonClient({ fetchImpl: async (input, init) => farSide.app.fetch(new Request(input instanceof Request ? input.url : String(input), init)) }),
    });
    const near = side({ gated: false, far });
    near.pump.start();
    cleanups.push(() => { near.pump.stop(); farSide.pump.stop(); });
    const sendFar = () => post(near.app, "/api/messages/send-far", { host: "sparky", session: FAR_SEAT, text: "the text", deliveryId: "l314-v10", waitMs: 2000 });

    const first = await sendFar();
    expect(await first.json()).toMatchObject({ messageId: "l314-v10" });
    expect(rowOf(near.db, "l314-v10")?.["sender_session"]).toMatch(/^shell:.+:on:near-host$|^shell:on:near-host$/);

    // The first send's row is now one an earlier daemon (or another OS user) wrote: a non-seat attribution that differs from today's.
    near.db.prepare("UPDATE outbox_entries SET sender_session = ? WHERE outbox_id = ?").run(storedSender, "l314-v10");

    const replay = await sendFar();
    expect(replay.status).toBe(200);
    const answer = await replay.json() as { outcome?: string; reason?: string; messageId?: string };
    expect(answer.reason).toBeUndefined();
    expect(answer.messageId).toBe("l314-v10");
    expect(["accepted", "received"]).toContain(answer.outcome);
    expect(rowOf(near.db, "l314-v10")?.["sender_session"]).toBe(storedSender);
  });
});

describe("39r49 L314 V11: an unsafe envelope label shows the operator label, not the OS user", () => {
  const envelope = (label: string) => wrapPaneEnvelope(label, "exec-cos@openrig", "hello");

  it("restamps a seat-like label to the configured operator label when one is set", () => {
    const restamped = restampLocalSpoofedEnvelope(envelope("build-impl@openrig"), { host: "stu", osUser: "jima", operatorLabel: "openrig-23" });
    const lines = restamped.split("\n");
    expect(lines[0]).toBe("From: openrig-23 (a shell on stu)");
    expect(lines[lines.length - 1]).toBe("↩ No reply path: openrig-23 is a shell on stu, not a seat; no rig address answers it");
    expect(restamped).not.toContain("jima");
    expect(restamped).not.toContain("build-impl@openrig");
  });

  it("falls to the OS user only when there is no operator label", () => {
    const restamped = restampLocalSpoofedEnvelope(envelope("build-impl@openrig"), { host: "stu", osUser: "jima", operatorLabel: null });
    expect(restamped.split("\n")[0]).toBe("From: jima (a shell on stu)");
  });
});

describe("39r49 L314 V16: a label equal to a seat's logical id is a known seat", () => {
  it("matches the logical id as written, in another case, and with its dots written as dashes, though no session is named that", () => {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    cleanups.push(() => db.close());
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-openrig', 'openrig')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime) VALUES ('node-alias', 'rig-openrig', 'ops.pilot', 'claude-code')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-alias', 'node-alias', 'worker-alpha@openrig', 'running')").run();
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRecords = new SqliteSessionRecords(db);
    const sessionRegistry = new SessionRegistry(sessionRecords);
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,
      seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry),
      outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), rigRepo, sessionRecords, tmuxAdapter: new TmuxAdapter(() => Promise.resolve("")),
    });
    // Controls: the session name itself and its member name are known; a stranger is not.
    expect(transport.isKnownSeat("worker-alpha@openrig")).toBe(true);
    expect(transport.isKnownSeat("worker-alpha")).toBe(true);
    expect(transport.isKnownSeat("nobody-here")).toBe(false);
    // The logical id is a seat's name too, by itself.
    expect(transport.isKnownSeat("ops.pilot")).toBe(true);
    expect(transport.isKnownSeat("OPS.PILOT")).toBe(true);
    expect(transport.isKnownSeat("ops-pilot")).toBe(true);
  });
});
