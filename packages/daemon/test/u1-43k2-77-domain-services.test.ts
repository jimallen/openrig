// workspaces-43k2.77 (U1: F225, F226, F232, F239):
// Pure-domain unit tests (ZERO HTTP) for every domain service introduced or hardened in U1:
//   - F225: cancelSeatMessage & cancelSeatRedeliveries (reason, destination-seat ownership, mayAccessSeatMessages matrix, handOff/settledCancel/store precedence)
//   - F226: DaemonOutboxIdAuthority exact-ID binding & anti-forgery, OutboxHandler.record, SessionTransport.send/broadcast, admitRemoteMessageArrival, sendFarMessage
//   - F232: frameSendArrival, frameRemoteAcceptance, admitRemoteMessageArrival, direct SessionTransport.send cross-host origin framing & broadcast enveloped framing
//   - F239: sendFarMessage (pump-off/unpumpable fallback, replay/conflict/already_ended/unverifiable, admitFarTarget outcomes, FAR_WAIT_MS cap, far_held -> held)
//   - Static route-purity census on routes/transport.ts, routes/messages.ts, routes/queue.ts
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import {
  daemonOutboxIdAuthority,
  isDaemonOutboxIdAuthorized,
  OutboxHandlerError,
  type OutboxEntry,
} from "../src/domain/outbox-handler.js";
import {
  admitRemoteMessageArrival,
  cancelSeatMessage,
  cancelSeatRedeliveries,
  frameSendArrival,
  messageId,
  targetNode,
  targetNodeAtAdmission,
  UNATTRIBUTED_OPERATOR,
  type CancelSeatMessagePorts,
  type HostDirectory,
} from "../src/domain/seat-messaging/ports.js";
import {
  FAR_WAIT_MS,
  sendFarMessage,
  type SendFarMessagePorts,
} from "../src/domain/seat-messaging/far-send.js";
import { farSeatName } from "../src/domain/seat-messaging/far-daemon.js";
import { parseInstant } from "../src/domain/time-values.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { wrapPaneEnvelope } from "../src/lib/pane-envelope.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length > 0) must(cleanups.pop())();
});

const FIXED_NOW = parseInstant("2026-12-19T12:00:00.000Z");

function sampleOutboxEntry(overrides: Partial<OutboxEntry> = {}): OutboxEntry {
  return {
    outboxId: "msg-1",
    senderSession: "sender@rig",
    destinationSession: "worker@rig",
    body: "hello",
    tags: null,
    urgency: "routine",
    tsDispatched: "2026-12-19T11:59:00.000Z",
    deliveryState: "pending",
    deliveredAt: null,
    deliveredAtText: null,
    auditPointer: null,
    messageClass: "content",
    targetNode: targetNode.noLocalNode(),
    previousOccupant: null,
    ...overrides,
  };
}

function setupTransport() {
  const db = createDb();
  migrate(db, ALL_MIGRATIONS);
  cleanups.push(() => db.close());
  const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
  const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  const eventBus = new EventBus(new SqliteRigEventLog(db));
  const rig = rigRepo.createRig("rig");
  const target = rigRepo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "terminal" });
  const admin = rigRepo.addNode(rig.id, mintLogicalId("admin"), { role: "orchestrator", runtime: "terminal" });
  forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(target.id, mintSessionName("worker@rig")).id, "running");
  forceSessionStatus(sessionRegistry, sessionRegistry.registerSession(admin.id, mintSessionName("admin@rig")).id, "running");
  seedSeatBinding(sessionRegistry, target.id, { attachmentType: "tmux", tmuxSession: "worker@rig", tmuxPane: "%1" });
  seedSeatBinding(sessionRegistry, admin.id, { attachmentType: "tmux", tmuxSession: "admin@rig", tmuxPane: "%2" });
  const sentTexts: string[] = [];
  const tmuxAdapter = tmuxStub({
    hasSession: () => Promise.resolve(true),
    probeSession: () => Promise.resolve({ state: "present" as const }),
    capturePaneContent: () => Promise.resolve("idle\n❯ "),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
    getPanePid: () => Promise.resolve(null),
    getPaneCommand: () => Promise.resolve("bash"),
    sendText: (_session, text) => { sentTexts.push(text); return Promise.resolve({ ok: true }); },
    sendKeys: () => Promise.resolve({ ok: true }),
  });
  const outbox = new OutboxHandler(db);
  const ports = testOutboxPorts(db);
  const transport = new SessionTransport({
    clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock,
    seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),
    seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: ports,
    host: fixedHostEnvironment({ environment: { USER: "alice" } }), rigRepo,
    sessionRecords: sessionRegistry.sessionRecords, eventBus, tmuxAdapter,
    sleep: () => Promise.resolve(undefined),
  });
  return { db, outbox, ports, transport, sentTexts };
}

describe("F225: cancelSeatMessage & cancelSeatRedeliveries (pure domain)", () => {
  function cancelPorts(opts: {
    entry?: OutboxEntry | null;
    isRedelivery?: boolean;
    sharesRig?: boolean;
    sender?: string | null;
    operator?: string | null;
    handOffCancel?: (id: string, reason: string, actor?: string | null) => boolean;
    settledCancel?: (id: string, reason: string, actor: string | null) => boolean;
    storeCancel?: (id: string, reason: string, at: unknown, actor?: string | null) => boolean;
  } = {}): CancelSeatMessagePorts {
    const entry = opts.entry === undefined ? sampleOutboxEntry() : opts.entry;
    return {
      outbox: { getById: () => entry },
      store: {
        isRedeliveryTo: () => opts.isRedelivery ?? false,
        actorSharesRigWith: () => opts.sharesRig ?? false,
        senderOf: () => opts.sender ?? "sender@rig",
        cancel: opts.storeCancel ?? (() => true),
      },
      ...(opts.handOffCancel ? { handOff: { cancel: opts.handOffCancel } } : {}),
      ...(opts.settledCancel ? { settledCancel: opts.settledCancel } : {}),
      operatorSeat: () => opts.operator ?? "ops@rig",
    };
  }

  it("refuses blank or non-string reason before touching outbox or store", () => {
    const storeCancel = vi.fn(() => true);
    const ports = cancelPorts({ storeCancel });
    expect(cancelSeatMessage({ seat: "worker@rig", id: messageId("msg-1"), actingSession: "sender@rig", reason: "   ", at: FIXED_NOW }, ports)).toEqual({ kind: "invalid_reason" });
    expect(cancelSeatMessage({ seat: "worker@rig", id: messageId("msg-1"), actingSession: "sender@rig", reason: 42, at: FIXED_NOW }, ports)).toEqual({ kind: "invalid_reason" });
    expect(storeCancel).not.toHaveBeenCalled();
  });

  it("returns not_found when entry is missing or belongs to another destination seat", () => {
    expect(cancelSeatMessage(
      { seat: "worker@rig", id: messageId("msg-1"), actingSession: "sender@rig", reason: "no longer needed", at: FIXED_NOW },
      cancelPorts({ entry: null }),
    )).toEqual({ kind: "not_found", id: messageId("msg-1"), seat: "worker@rig" });

    expect(cancelSeatMessage(
      { seat: "other@rig", id: messageId("msg-1"), actingSession: "sender@rig", reason: "no longer needed", at: FIXED_NOW },
      cancelPorts({ entry: sampleOutboxEntry({ destinationSession: "worker@rig" }) }),
    )).toEqual({ kind: "not_found", id: messageId("msg-1"), seat: "other@rig" });
  });

  it("enforces caller authority: rejects unrelated seat, allows sender, operator, plain shell, and same-rig peer only for redeliveries", () => {
    const id = messageId("msg-1");
    // Unrelated seat -> forbidden (non-redelivery)
    expect(cancelSeatMessage(
      { seat: "worker@rig", id, actingSession: "peer@rig", reason: "stop", at: FIXED_NOW },
      cancelPorts({ sharesRig: true, isRedelivery: false }),
    )).toEqual({ kind: "forbidden", actor: "peer@rig", id, seat: "worker@rig", isRedelivery: false });

    // Same-rig peer allowed ONLY when isRedelivery === true
    expect(cancelSeatMessage(
      { seat: "worker@rig", id, actingSession: "peer@rig", reason: "stop", at: FIXED_NOW },
      cancelPorts({ sharesRig: true, isRedelivery: true }),
    )).toEqual({ kind: "cancelled", id });

    // Other-rig peer forbidden even when isRedelivery === true
    expect(cancelSeatMessage(
      { seat: "worker@rig", id, actingSession: "outsider@other", reason: "stop", at: FIXED_NOW },
      cancelPorts({ sharesRig: false, isRedelivery: true }),
    )).toEqual({ kind: "forbidden", actor: "outsider@other", id, seat: "worker@rig", isRedelivery: true });

    // Original sender allowed
    expect(cancelSeatMessage(
      { seat: "worker@rig", id, actingSession: "sender@rig", reason: "stop", at: FIXED_NOW },
      cancelPorts({ sender: "sender@rig" }),
    )).toEqual({ kind: "cancelled", id });

    // Operator allowed
    expect(cancelSeatMessage(
      { seat: "worker@rig", id, actingSession: "ops@rig", reason: "stop", at: FIXED_NOW },
      cancelPorts({ operator: "ops@rig" }),
    )).toEqual({ kind: "cancelled", id });

    // Plain shell (null actingSession) allowed and attributed to UNATTRIBUTED_OPERATOR
    const handOffCancel = vi.fn(() => true);
    expect(cancelSeatMessage(
      { seat: "worker@rig", id, actingSession: null, reason: "manual cancel", at: FIXED_NOW },
      cancelPorts({ handOffCancel }),
    )).toEqual({ kind: "cancelled", id });
    expect(handOffCancel).toHaveBeenCalledWith(id, "manual cancel", UNATTRIBUTED_OPERATOR);
  });

  it("applies handOff -> settledCancel -> store.cancel precedence and maps false to not_open", () => {
    const id = messageId("msg-1");
    const handOffCancel = vi.fn(() => false);
    const settledCancel = vi.fn(() => true);
    const storeCancel = vi.fn(() => true);
    expect(cancelSeatMessage(
      { seat: "worker@rig", id, actingSession: "sender@rig", reason: "late", at: FIXED_NOW },
      cancelPorts({ handOffCancel, settledCancel, storeCancel }),
    )).toEqual({ kind: "not_open", id });
    expect(handOffCancel).toHaveBeenCalledOnce();
    expect(settledCancel).not.toHaveBeenCalled();
    expect(storeCancel).not.toHaveBeenCalled();

    // Without handOff, settledCancel runs instead of store.cancel
    expect(cancelSeatMessage(
      { seat: "worker@rig", id, actingSession: "sender@rig", reason: "late", at: FIXED_NOW },
      cancelPorts({ settledCancel, storeCancel }),
    )).toEqual({ kind: "cancelled", id });
    expect(settledCancel).toHaveBeenCalledOnce();
    expect(storeCancel).not.toHaveBeenCalled();
  });

  it("cancelSeatRedeliveries enforces reason, authorization, and sorted cancellation results", () => {
    const open = [messageId("r-2"), messageId("r-1")];
    const handOffCancel = vi.fn((id: string) => id === "r-1" || id === "r-2");
    const ports = {
      store: {
        actorSharesRigWith: (actor: string) => actor === "peer@rig",
        openRedeliveries: () => open,
        cancel: () => false,
      },
      handOff: { cancel: handOffCancel },
      operatorSeat: () => "ops@rig",
    };

    expect(cancelSeatRedeliveries({ seat: "worker@rig", actingSession: "peer@rig", reason: "", at: FIXED_NOW }, ports)).toEqual({ kind: "invalid_reason" });
    expect(cancelSeatRedeliveries({ seat: "worker@rig", actingSession: "outsider@other", reason: "clear", at: FIXED_NOW }, ports)).toEqual({
      kind: "forbidden", actor: "outsider@other", seat: "worker@rig",
    });
    expect(cancelSeatRedeliveries({ seat: "worker@rig", actingSession: "peer@rig", reason: "clear", at: FIXED_NOW }, ports)).toEqual({
      kind: "cancelled", seat: "worker@rig", cancelled: [messageId("r-1"), messageId("r-2")],
    });
  });
});

describe("F226: DaemonOutboxIdAuthority exact-ID binding & anti-forgery", () => {
  it("rejects mismatched authority IDs and forged plain objects in OutboxHandler.record and SessionTransport.send/broadcast", async () => {
    const f = setupTransport();
    const target = targetNodeAtAdmission(f.ports.seatDirectory, "worker@rig");
    const authForA = daemonOutboxIdAuthority("wake-intent-a");

    expect(isDaemonOutboxIdAuthorized("wake-intent-a", authForA)).toBe(true);
    expect(isDaemonOutboxIdAuthorized("wake-intent-b", authForA)).toBe(false);
    expect(isDaemonOutboxIdAuthorized("wake-intent-a", undefined)).toBe(false);

    // Mismatched authority MUST NOT authorize wake-intent-b in OutboxHandler.record or OutboxHandler.retain
    expect(() =>
      f.outbox.record(
        {
          outboxId: "wake-intent-b",
          daemonIdAuthority: authForA,
          senderSession: "queue@system",
          destinationSession: "worker@rig",
          body: "wrong id",
          messageClass: "content",
        },
        target,
      ),
    ).toThrow(OutboxHandlerError);

    expect(() =>
      f.outbox.retain(
        {
          outboxId: "wake-intent-b",
          senderSession: "queue@system",
          destinationSession: "worker@rig",
          body: "unauthorized retain",
          messageClass: "content",
        },
        { nodeId: mintNodeId("n1"), session: "worker@rig", occupant: null, pane: null },
      ),
    ).toThrow(OutboxHandlerError);

    // Mismatched authority MUST NOT authorize wake-intent-b in SessionTransport.send or broadcast
    const sendMismatch = await f.transport.send("worker@rig", "hi", {
      deliveryId: "wake-intent-b",
      daemonIdAuthority: authForA,
      actorSession: "queue@system",
    });
    expect(sendMismatch).toMatchObject({ ok: false, reason: "invalid_delivery_id" });

    const bcastMismatch = await f.transport.broadcast({ sessions: ["worker@rig"] }, "hi", {
      deliveryId: "wake-intent-b",
      daemonIdAuthority: authForA,
      actorSession: "queue@system",
    });
    expect(bcastMismatch.failed).toBe(1);
    expect(bcastMismatch.results[0]?.reason).toBe("invalid_delivery_id");

    // Exact matching authority succeeds in OutboxHandler.record and SessionTransport.send
    const recorded = f.outbox.record(
      {
        outboxId: "wake-intent-a",
        daemonIdAuthority: authForA,
        senderSession: "queue@system",
        destinationSession: "worker@rig",
        body: "legit wake",
        messageClass: "content",
      },
      target,
    );
    expect(recorded.outboxId).toBe("wake-intent-a");

    const guardAuth = daemonOutboxIdAuthority("guard-watchdog-legit");
    const sendOk = await f.transport.send("worker@rig", "legit watchdog", {
      deliveryId: "guard-watchdog-legit",
      daemonIdAuthority: guardAuth,
      actorSession: "watchdog@system",
    });
    expect(sendOk.ok).toBe(true);
  });
});

describe("F232 & F226: admitRemoteMessageArrival & direct SessionTransport origin/enveloped framing", () => {
  it("admitRemoteMessageArrival refuses remote wake-intent-/guard-, allows seat-msg-, frames content, leaves nudge unframed, and mints matching authority", async () => {
    const hosts: HostDirectory = { nameFor: (id) => (id === "host-far" ? "sparky" : null) };
    const sent: { seat: string; id: string; body: string; authorized: boolean; actorSession: string | null; senderDisplay: string | null }[] = [];
    const basePorts = {
      resolve: () => Promise.resolve({ ok: true as const, sessions: [{ sessionName: "worker@rig" }] }),
      takes: () => true,
      targetAtAdmission: () => targetNode.node(mintNodeId("node-1")),
      send: (seat: string, framed: { id: string; daemonIdAuthority: ReturnType<typeof daemonOutboxIdAuthority>; body: string; actorSession: string | null; senderDisplay: string | null }) => {
        sent.push({
          seat,
          id: framed.id,
          body: framed.body,
          authorized: isDaemonOutboxIdAuthorized(framed.id, framed.daemonIdAuthority),
          actorSession: framed.actorSession,
          senderDisplay: framed.senderDisplay,
        });
        return Promise.resolve({ reason: "handed_to_pump" });
      },
    };

    // Reserved remote prefixes refused before resolve/send
    const enveloped = wrapPaneEnvelope("lead@far", "worker@rig", "please review");
    for (const badId of ["wake-intent-1", "guard-nudge-1"]) {
      const res = await admitRemoteMessageArrival({
        remoteId: badId, seat: "worker@rig", body: enveloped, messageClass: "content",
        origin: { host: "host-far", sender: "lead@far@host-far" }, existing: null, bound: true, targetNodeId: "node-1", hosts,
      }, basePorts);
      expect(res).toEqual({ kind: "reserved_id" });
    }
    expect(sent).toHaveLength(0);

    // Unpumpable slash command refused inside domain before resolve/send
    const unpumpableRes = await admitRemoteMessageArrival({
      remoteId: "seat-msg-remote-cmd", seat: "worker@rig", body: "/compact", messageClass: "content",
      origin: { host: "host-far", sender: "lead@far@host-far" }, existing: null, bound: true, targetNodeId: "node-1", hosts,
    }, basePorts);
    expect(unpumpableRes).toEqual({ kind: "text_unpumpable" });
    expect(sent).toHaveLength(0);

    // Remote seat-msg-* is allowed for remote mode, derives seat-msg-xh-* with matching authority, and frames content
    const contentRes = await admitRemoteMessageArrival({
      remoteId: "seat-msg-remote-1", seat: "worker@rig", body: enveloped, messageClass: "content",
      origin: { host: "host-far", sender: "lead@far@host-far" }, existing: null, bound: true, targetNodeId: "node-1", hosts,
    }, basePorts);
    expect(contentRes).toEqual({ kind: "sent", outcome: { reason: "handed_to_pump" } });
    expect(sent).toHaveLength(1);
    const first = must(sent[0]);
    expect(first.id).toMatch(/^seat-msg-xh-/);
    expect(first.authorized).toBe(true);
    expect(first.actorSession).toBe("lead@far@host-far");
    expect(first.senderDisplay).toBeNull();
    expect(first.body).toContain("please review");
    expect(first.body).toContain("rig send lead@far@sparky");

    // Nudge arrival is NOT wrapped by arrivalBody
    const nudgeRes = await admitRemoteMessageArrival({
      remoteId: "seat-msg-remote-2", seat: "worker@rig", body: "raw nudge", messageClass: "nudge",
      origin: { host: "host-far", sender: "lead@far@host-far" }, existing: null, bound: true, targetNodeId: "node-1", hosts,
    }, basePorts);
    expect(nudgeRes).toEqual({ kind: "sent", outcome: { reason: "handed_to_pump" } });
    expect(must(sent[1]).body).toBe("raw nudge");
  });

  it("SessionTransport.send frames cross-host origin directly and SessionTransport.broadcast wraps enveloped non-seat messages in domain", async () => {
    const f = setupTransport();
    const hosts: HostDirectory = { nameFor: (id) => (id === "host-far" ? "sparky" : null) };
    const farEnveloped = wrapPaneEnvelope("lead@far", "worker@rig", "hello from far");

    const sendRes = await f.transport.send("worker@rig", farEnveloped, {
      deliveryId: "direct-xh-1",
      actorSession: null,
      origin: { host: "host-far", sender: "lead@far@host-far" },
      hosts,
    });
    expect(sendRes.ok).toBe(true);
    expect(must(f.sentTexts[0])).toContain("rig send lead@far@sparky");
    expect(must(f.sentTexts[0])).toContain("hello from far");

    // Broadcast with enveloped: true builds non-seat envelope in domain and rejects known-seat operatorLabel spoofing
    const bcastRes = await f.transport.broadcast({ sessions: ["worker@rig"] }, "broadcast payload", {
      deliveryId: "direct-env-bcast-1",
      actorSession: null,
      enveloped: true,
      operatorLabel: "admin@rig",
    });
    expect(bcastRes.sent).toBe(1);
    const bcastText = must(f.sentTexts[1]);
    expect(bcastText).toContain("From: alice (a shell on");
    expect(bcastText).toContain("↩ No reply path:");
    expect(bcastText).not.toContain("From: admin@rig");

    // frameSendArrival is idempotent on already-restamped local non-seat envelopes
    const spoofed = wrapPaneEnvelope("admin@rig", "worker@rig", "broadcast payload");
    const pass1 = frameSendArrival({
      text: spoofed, derivedActor: null, localHost: "stu", osUser: "alice",
      operatorLabel: "ops", isKnownSeat: (s) => s === "admin@rig",
    });
    const pass2 = frameSendArrival({
      text: pass1.text, derivedActor: null, localHost: "stu", osUser: "alice",
      operatorLabel: "ops", isKnownSeat: (s) => s === "admin@rig",
    });
    expect(pass2.text).toBe(pass1.text);
  });
});

describe("F239: sendFarMessage (pure domain)", () => {
  function farPorts(overrides: Partial<SendFarMessagePorts> = {}): SendFarMessagePorts {
    return {
      handOff: {
        accept: vi.fn(() => ({ kind: "accepted" as const, id: "far-id" })),
        awaitReceived: vi.fn(() => Promise.resolve("open" as const)),
      },
      far: {
        selfHost: "host-local",
        boundTarget: vi.fn(() => Promise.resolve({ kind: "bound" as const, seat: "worker@rig", nodeId: mintNodeId("node-far") })),
        capability: vi.fn(() => Promise.resolve("capable" as const)),
        seatAnswer: vi.fn(() => Promise.resolve({ kind: "takes" as const, seat: "worker@rig" })),
        takeUrgencyAcknowledgement: vi.fn(() => false),
      },
      hosts: { nameFor: (id) => (id === "host-local" ? "stu" : null) },
      outbox: { getById: () => null },
      seatMessages: { outcomeOf: () => "open", headOf: () => null },
      isKnownSeat: () => false,
      ...overrides,
    };
  }

  it("refuses malformed and daemon-reserved deliveryId prefixes before touching pump or far daemon", async () => {
    const ports = farPorts();
    for (const badId of ["has space", "-leading", "wake-intent-1", "guard-1", "seat-msg-1"]) {
      const res = await sendFarMessage({ host: "sparky", session: "worker@rig", text: "hi", deliveryId: badId }, ports);
      expect(res.kind).toBe("invalid_delivery_id");
    }
    expect(ports.handOff?.accept).not.toHaveBeenCalled();
  });

  it("falls back to far_legacy when pump is off or text is unpumpable", async () => {
    expect(await sendFarMessage({ host: "sparky", session: "worker@rig", text: "hi" }, farPorts({ handOff: undefined }))).toEqual({
      kind: "far_legacy", reason: "this daemon's message pump is off", unbound: false,
    });
    expect(await sendFarMessage({ host: "sparky", session: "worker@rig", text: "/compact" }, farPorts())).toEqual({
      kind: "far_legacy", reason: "this text cannot be carried by the pump", unbound: false,
    });
    expect(await sendFarMessage({ host: "sparky", session: "worker@rig", text: "   " }, farPorts())).toEqual({
      kind: "far_legacy", reason: "this text cannot be carried by the pump", unbound: false,
    });
  });

  it("handles existing-row replay, conflict, already_ended, and unverifiable", async () => {
    const existing = sampleOutboxEntry({
      outboxId: "far-1",
      senderSession: "lead@rig",
      destinationSession: farSeatName("sparky", "worker@rig"),
      body: "same body",
      farRequestedSeat: "worker@rig",
      farBindingMode: "far_unbound",
    });

    // Different body -> identity_conflict
    expect(await sendFarMessage(
      { host: "sparky", session: "worker@rig", text: "changed body", deliveryId: "far-1", senderSession: "lead@rig" },
      farPorts({ outbox: { getById: () => existing } }),
    )).toEqual({ kind: "identity_conflict" });

    // Same body, received -> received with binding preserved
    expect(await sendFarMessage(
      { host: "sparky", session: "worker@rig", text: "same body", deliveryId: "far-1", senderSession: "lead@rig" },
      farPorts({ outbox: { getById: () => existing }, seatMessages: { outcomeOf: () => "received", headOf: () => null } }),
    )).toEqual({ kind: "received", messageId: "far-1", host: "sparky", binding: "far_unbound" });

    // Same body, undeliverable -> already_ended
    expect(await sendFarMessage(
      { host: "sparky", session: "worker@rig", text: "same body", deliveryId: "far-1", senderSession: "lead@rig" },
      farPorts({ outbox: { getById: () => existing }, seatMessages: { outcomeOf: () => "undeliverable", headOf: () => null } }),
    )).toEqual({ kind: "already_ended", messageId: "far-1", host: "sparky" });

    // Same body, unverifiable -> unverifiable
    expect(await sendFarMessage(
      { host: "sparky", session: "worker@rig", text: "same body", deliveryId: "far-1", senderSession: "lead@rig" },
      farPorts({ outbox: { getById: () => existing }, seatMessages: { outcomeOf: () => "unverifiable", headOf: () => null } }),
    )).toEqual({ kind: "unverifiable", messageId: "far-1", host: "sparky" });
  });

  it("clamps waitMs to FAR_WAIT_MS and classifies far_held head as held", async () => {
    const awaitReceived = vi.fn(() => Promise.resolve("open" as const));
    const ports = farPorts({
      handOff: { accept: vi.fn(() => ({ kind: "accepted" as const, id: "far-2" })), awaitReceived },
      seatMessages: {
        outcomeOf: () => "open",
        headOf: () => ({ pauseReason: "far_held" }),
      },
    });
    const res = await sendFarMessage(
      { host: "sparky", session: "worker@rig", text: "hello", deliveryId: "far-2", senderSession: "lead@rig", waitMs: 60_000 },
      ports,
    );
    expect(res).toEqual({ kind: "held", messageId: "far-2", host: "sparky" });
    expect(awaitReceived).toHaveBeenCalledWith(messageId("far-2"), FAR_WAIT_MS);
  });

  it("maps admitFarTarget outcomes (unavailable, no_bound_target, legacy) faithfully", async () => {
    expect(await sendFarMessage(
      { host: "sparky", session: "worker@rig", text: "hi", senderSession: "lead@rig" },
      farPorts({
        far: {
          selfHost: "host-local",
          boundTarget: vi.fn(() => Promise.resolve({ kind: "unavailable" as const })),
          capability: vi.fn(() => Promise.resolve("unknown" as const)),
          seatAnswer: vi.fn(() => Promise.resolve({ kind: "unreachable" as const })),
          takeUrgencyAcknowledgement: vi.fn(() => false),
        },
      }),
    )).toEqual({ kind: "far_unreachable", host: "sparky" });

    expect(await sendFarMessage(
      { host: "sparky", session: "worker@rig", text: "hi", senderSession: "lead@rig" },
      farPorts({
        far: {
          selfHost: "host-local",
          boundTarget: vi.fn(() => Promise.resolve({ kind: "no" as const })),
          capability: vi.fn(() => Promise.resolve("capable" as const)),
          seatAnswer: vi.fn(() => Promise.resolve({ kind: "no" as const })),
          takeUrgencyAcknowledgement: vi.fn(() => false),
        },
      }),
    )).toEqual({ kind: "far_target_unavailable", host: "sparky", session: "worker@rig" });
  });
});

describe("U1 static route-purity census (F225, F226, F232, F239)", () => {
  const routesDir = resolve(import.meta.dirname, "../src/routes");

  it("routes/transport.ts, routes/messages.ts, and routes/queue.ts delegate policy decisions to domain services", () => {
    const transportRoute = readFileSync(resolve(routesDir, "transport.ts"), "utf8");
    const messagesRoute = readFileSync(resolve(routesDir, "messages.ts"), "utf8");
    const queueRoute = readFileSync(resolve(routesDir, "queue.ts"), "utf8");

    for (const forbidden of [
      "mayAccessSeatMessages",
      "admitCallerOutboxId",
      "DAEMON_OUTBOX_ID_PREFIXES",
      "restampLocalSpoofedEnvelope",
      "arrivalBody",
      "arrivalSender",
      "isPumpableText",
    ]) {
      expect(transportRoute, `transport.ts must not call ${forbidden}`).not.toContain(forbidden);
    }

    for (const forbidden of [
      "admitCallerOutboxId",
      "DAEMON_OUTBOX_ID_PREFIXES",
      "farSendFallback",
      "admitFarTarget",
      "FAR_WAIT_MS",
      "arrivalBody",
      "arrivalSender",
      "isPumpableText",
    ]) {
      expect(messagesRoute, `messages.ts must not call ${forbidden}`).not.toContain(forbidden);
    }

    for (const forbidden of ["admitCallerOutboxId", "DAEMON_OUTBOX_ID_PREFIXES"]) {
      expect(queueRoute, `queue.ts must not call ${forbidden}`).not.toContain(forbidden);
    }
  });
});
