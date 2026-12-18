import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
import { senderAlias, submitAlias } from "./helpers/sender-alias.js";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import type Database from "better-sqlite3";
import { migrate } from "../src/db/migrate.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { EventBus } from "../src/domain/event-bus.js";
import { setSelfHostId, getSelfHostId } from "../src/domain/hosts/fanout-contract.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import type { AgentActivity } from "../src/domain/agent-activity.js";
import { parseInstant } from "../src/domain/time-values.js";
import type { RunnerSendReadinessSource } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { transportRoutes } from "../src/routes/transport.js";
import { labelForTmuxSend } from "../src/domain/outbox-handler.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { outboxTargetNodeSchema } from "../src/db/migrations/135_outbox_target_node.js";
import { outboxOutcomeLabelSchema } from "../src/db/migrations/117_outbox_outcome_label.js";
import { nativeInboxSchema } from "../src/db/migrations/118_native_inbox.js";
import { createFullTestDb } from "./helpers/test-app.js";
import type { HostDirectory } from "../src/domain/seat-messaging/reply-path.js";
import { wrapPaneEnvelope } from "../src/lib/pane-envelope.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
interface TransportJson {
  ok: boolean;
  sessionName: string;
  verified: boolean;
  outcome: string;
  reason: string;
  warning: string;
  error: string;
  sent: boolean | number;
  attempts: number;
  activity: { state: string };
  total: number;
  failed: number;
  results: { ok: boolean; sessionName: string; reason?: string; error?: string; warning?: string }[];
}

function setupDb(): Database.Database {
  return createFullTestDb();
}

function mockTmux(overrides?: Partial<{
  hasSession: (name: string) => Promise<boolean>;
  sendMessage: (target: string, text: string) => Promise<TmuxResult>;
  sendText: (target: string, text: string) => Promise<TmuxResult>;
  submitInput: (target: string) => Promise<TmuxResult>;
  sendKeys: (target: string, keys: string[]) => Promise<TmuxResult>;
  capturePaneContent: (paneId: string, lines?: number) => Promise<string | null>;
  getPaneCommand: (paneId: string) => Promise<string | null>;
}>): TmuxAdapter {
  return stubOf<TmuxAdapter>({
    hasSession: overrides?.hasSession ?? (() => Promise.resolve(true)),
    probeSession: async (name: string) =>
      (await (overrides?.hasSession ?? (() => Promise.resolve(true)))(name))
        ? { state: "present" as const }
        : { state: "absent" as const },
    get sendMessage() { return senderAlias(this, "sendText"); },
    sendText: overrides?.sendText ?? (() => Promise.resolve({ ok: true as const })),
    get submitInput() { return submitAlias(this); },
    sendKeys: overrides?.sendKeys ?? (() => Promise.resolve({ ok: true as const })),
    capturePaneContent: overrides?.capturePaneContent ?? (() => Promise.resolve("idle\n❯ ")),
    createSession: () => Promise.resolve({ ok: true as const }),
    killSession: () => Promise.resolve({ ok: true as const }),
    listSessions: () => Promise.resolve([]),
    listWindows: () => Promise.resolve([]),
    listPanes: () => Promise.resolve([]),
    startPipePane: () => Promise.resolve({ ok: true as const }),
    stopPipePane: () => Promise.resolve({ ok: true as const }),
    getPanePid: () => Promise.resolve(null),
    getPaneCommand: overrides?.getPaneCommand ?? (() => Promise.resolve(null)),
  });
}

function createApp(deps: { sessionTransport: SessionTransport; outboxHandler?: OutboxHandler; operatorSeatName?: string | undefined; hosts?: HostDirectory | undefined }): Hono<{ Variables: Record<string, unknown> }> {
  const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
  app.use("*", async (c, next) => {
    c.set("sessionTransport", deps.sessionTransport);
    if (deps.operatorSeatName !== undefined) {
      c.set("settingsStore", { resolveOne: (key: string) => ({ value: key === "workspace.operator_seat_name" ? deps.operatorSeatName : "" }) });
    }
    if (deps.outboxHandler) c.set("outboxHandler", deps.outboxHandler);
    await next();
  });
  app.route("/api/transport", transportRoutes(deps.hosts ? { hosts: deps.hosts } : undefined));
  return app;
}

describe("transport routes", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;

  beforeEach(() => {
    db = setupDb();
    rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
  });

  afterEach(() => {
    db.close();
  });

  function seedRig() {
    const rig = rigRepo.createRig("my-rig");
    const node1 = rigRepo.addNode(rig.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    const sess1 = sessionRegistry.registerSession(node1.id, mintSessionName("dev-impl@my-rig"));
    forceSessionStatus(sessionRegistry, sess1.id, "running");
    seedSeatBinding(sessionRegistry, node1.id, { tmuxSession: "dev-impl@my-rig" });

    const node2 = rigRepo.addNode(rig.id, mintLogicalId("dev.qa"), { role: "worker", runtime: "codex" });
    const sess2 = sessionRegistry.registerSession(node2.id, mintSessionName("dev-qa@my-rig"));
    forceSessionStatus(sessionRegistry, sess2.id, "running");
    seedSeatBinding(sessionRegistry, node2.id, { tmuxSession: "dev-qa@my-rig" });
    return { rig, node1, node2 };
  }

  function seedExternalCliRig() {
    const rig = rigRepo.createRig("rigged-buildout");
    const node = rigRepo.addNode(rig.id, mintLogicalId("orch1.lead"), { role: "orchestrator", runtime: "claude-code" });
    const session = sessionRegistry.registerClaimedSession(node.id, "orch1-lead@rigged-buildout");
    seedSeatBinding(sessionRegistry, node.id, {
      attachmentType: "external_cli",
      externalSessionName: mintSessionName("orch1-lead@rigged-buildout"),
    });
    return { rig, node, session };
  }

  it("POST /send with valid session returns 200 with SendResult", async () => {
    seedRig();
    const tmux = mockTmux();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TransportJson;
    expect(body.ok).toBe(true);
    expect(body.sessionName).toBe("dev-impl@my-rig");
  });

  // ── A3 (P22) — auto-record dispatched sends into the sender-side outbox, so a DERIVED send cannot
  //    accept-and-drop at the audit layer (the specimen-5 window: no outbox row, attribution survived
  //    only via provider JSONL). Strictly DOWNSTREAM of the certified header-derivation (uses the
  //    already-derived actor, never re-derives). ──
  function outboxRows(): Record<string, unknown>[] {
    return db.prepare("SELECT * FROM outbox_entries ORDER BY rowid").all() as Record<string, unknown>[];
  }
  function sendApp() {
    // createFullTestDb excludes 027 (outbox is not on the shared core edge — P24); migrate it inline,
    // plus the 067 identity_provenance column (outbox part), so the auto-record can stamp the era.
    migrate(db, [outboxEntriesSchema, outboxOutcomeLabelSchema, nativeInboxSchema, outboxTargetNodeSchema]);
    const hasProv = (db.prepare("PRAGMA table_info(outbox_entries)").all() as { name: string }[])
      .some((c) => c.name === "identity_provenance");
    if (!hasProv) db.exec("ALTER TABLE outbox_entries ADD COLUMN identity_provenance TEXT");
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: mockTmux() });
    return createApp({ sessionTransport: transport, outboxHandler: new OutboxHandler(db) });
  }

  it("A3 — a DERIVED send auto-records exactly ONE outbox row (sender=derived actor, provenance=transport:v1)", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello" }),
    });
    expect(res.status).toBe(200);
    const rows = outboxRows();
    expect(rows).toHaveLength(1); // exactly one, not zero, not two
    expect(must(rows[0])["sender_session"]).toBe("orch@my-rig"); // the DERIVED actor, never a body claim
    expect(must(rows[0])["destination_session"]).toBe("dev-impl@my-rig");
    expect(must(rows[0])["body"]).toBe("hello");
    expect(must(rows[0])["identity_provenance"]).toBe("transport:v1"); // era-stamp from the run, not hardcoded-lying
  });

  // OF-74 — the single-send path recorded its outbox row but never settled it, so every derived
  // send stayed `pending` forever (10,153 aged `transport:v1` rows on the live DB). The broadcast
  // path settles per row (A3b); a successful single send must settle exactly the same way.
  it("OF-74 — a successful derived single send settles its outbox row as delivered (same as broadcast), stamping delivered_at", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "settle me" }),
    });
    expect(res.status).toBe(200);
    const rows = outboxRows();
    expect(rows).toHaveLength(1);
    expect(must(rows[0])["delivery_state"]).toBe("delivered"); // not left `pending`
    expect(typeof must(rows[0])["delivered_at"]).toBe("string");
    expect(Number.isNaN(Date.parse(String(must(rows[0])["delivered_at"])))).toBe(false);
  });

  // Native comms step 1: the settled row carries the path and the send's own render evidence, read from the same
  // result the route returned (so the label cannot claim a render the transport did not report).
  it("native comms step 1 — a derived single send labels its row with path tmux and the send's render evidence", async () => {
    seedRig();
    sendApp(); // migrates 027 and the 067 column, as the neighbouring tests do
    migrate(db, [outboxOutcomeLabelSchema]);
    const appWithLabels = createApp({ sessionTransport: new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: mockTmux() }), outboxHandler: new OutboxHandler(db) });
    const res = await appWithLabels.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "label me" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; verified?: boolean; outcome?: string; reason?: string };
    const rows = outboxRows();
    expect(rows).toHaveLength(1);
    expect(must(rows[0])["delivery_path"]).toBe("tmux");
    expect(must(rows[0])["ack_evidence"]).toBe(labelForTmuxSend(body).evidence);
    // no `verify` requested: the result makes no render claim, so the label says only that the send landed
    expect(body.outcome).toBeUndefined();
    expect(must(rows[0])["ack_evidence"]).toBe("send_ok");
    // with verify, the mock pane never shows the text, so the transport reports an unconfirmed render, and the label follows it
    const verified = await appWithLabels.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "label me too", verify: true }),
    });
    const vbody = (await verified.json()) as { outcome?: string };
    expect([verified.status, vbody.outcome, must(outboxRows()[1])["ack_evidence"]]).toEqual([200, "rendered-unconfirmed", "render_unconfirmed"]);
  });

  // workspaces-o9o.16: the CLI's direct cross-host send (verify, force, wait-for-idle, or a far daemon with no accept route) states its origin;
  // the far end names the host and says whether a reply works, exactly as on /api/messages/accept.
  describe("a send from another host that states its origin", () => {
    const STU = "host-148dbc2f";
    const SENT = "2026-11-16T09:44:00.000Z";
    const named: HostDirectory = { nameFor: (id) => (id === STU ? "stu" : null) };
    const envelope = (from: string | undefined) => wrapPaneEnvelope(from, "dev-impl@my-rig", "hello", { stampISO: SENT });
    const lines = (from: string, reply: string) => [`From: ${from}`, "To: dev-impl@my-rig", "Sent: 11-16 09:44Z", "---", "hello", "---", reply].join("\n");
    function arrivalApp(pasted: string[], hosts: HostDirectory | null = named) {
      migrate(db, [outboxEntriesSchema, outboxOutcomeLabelSchema, nativeInboxSchema, outboxTargetNodeSchema]);
      if (!(db.prepare("PRAGMA table_info(outbox_entries)").all() as { name: string }[]).some((c) => c.name === "identity_provenance")) {
        db.exec("ALTER TABLE outbox_entries ADD COLUMN identity_provenance TEXT");
      }
      const tmux = mockTmux({ sendText: (_target, text) => { pasted.push(text); return Promise.resolve({ ok: true as const }); } });
      return createApp({ sessionTransport: new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux }), outboxHandler: new OutboxHandler(db), hosts: hosts ?? undefined });
    }
    const send = (app: ReturnType<typeof createApp>, body: Record<string, unknown>) => app.request("/api/transport/send", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ session: "dev-impl@my-rig", ...body }) });

    it("a shell with no label: the pane and the row say it is a shell on stu, with no reply path", async () => {
      seedRig();
      const pasted: string[] = [];
      const res = await send(arrivalApp(pasted), { text: envelope(undefined), deliveryId: "o9o16-a", origin: { host: STU, sender: "unknown" } });
      expect(res.status).toBe(200);
      const want = lines("a shell on stu", "↩ No reply path: a shell on stu is not a seat; no rig address answers it");
      expect(outboxRows().map((r) => r["body"])).toEqual([want]);
      expect(pasted.join("")).toContain(want.split("\n")[0]);
      expect(pasted.join("")).not.toContain("<unknown sender>");
    });

    it("a seat of the origin host: the reply line is a command that reaches it from here", async () => {
      seedRig();
      await send(arrivalApp([]), { text: envelope(`build-impl@openrig@${STU}`), deliveryId: "o9o16-b", origin: { host: STU, sender: `build-impl@openrig@${STU}` } });
      expect(outboxRows().map((r) => r["body"])).toEqual([lines("build-impl@openrig@stu", "↩ Reply: rig send build-impl@openrig@stu '...'")]);
    });

    it("a driven prompt rides as written even when it states an origin", async () => {
      seedRig();
      const pasted: string[] = [];
      await send(arrivalApp(pasted), { text: envelope(undefined), dangerouslyInteract: true, reason: "o9o16 row", origin: { host: STU, sender: "unknown" } });
      expect(pasted.join("")).toContain("From: <unknown sender>");
      expect(pasted.join("")).not.toContain("a shell on stu");
    });

    it("a resend under the id after this host learned the origin's name is the same message", async () => {
      seedRig();
      let name: string | null = null;
      const app = arrivalApp([], { nameFor: () => name });
      expect((await send(app, { text: envelope(undefined), deliveryId: "o9o16-r", origin: { host: STU, sender: "unknown" } })).status).toBe(200);
      name = "stu";
      const again = await send(app, { text: envelope(undefined), deliveryId: "o9o16-r", origin: { host: STU, sender: "unknown" } });
      expect(again.status).not.toBe(409);
      expect(outboxRows().map((r) => r["body"])).toEqual([lines(`a shell on ${STU}`, `↩ No reply path: a shell on ${STU} is not a seat; no rig address answers it`)]);
    });

    it("no origin, an origin that does not hold together, or no registry port: the text rides as the sender wrote it", async () => {
      seedRig();
      const app = arrivalApp([]);
      await send(app, { text: envelope(undefined), deliveryId: "o9o16-c" });
      await send(app, { text: envelope(undefined), deliveryId: "o9o16-d", origin: { host: STU, sender: "build-impl@openrig@host-other" } });
      await send(arrivalApp([], null), { text: envelope(undefined), deliveryId: "o9o16-e", origin: { host: STU, sender: "unknown" } });
      expect(outboxRows().map((r) => r["body"])).toEqual([envelope(undefined), envelope(undefined), envelope(undefined)]);
    });
  });

  it("OF-74 — N successful single sends leave ZERO pending rows (the live-DB symptom: pending rows accruing per send)", async () => {
    seedRig();
    const app = sendApp();
    for (const text of ["one", "two", "three"]) {
      const res = await app.request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
        body: JSON.stringify({ session: "dev-impl@my-rig", text }),
      });
      expect(res.status).toBe(200);
    }
    expect(outboxRows()).toHaveLength(3);
    expect(outboxRows().filter((r) => r["delivery_state"] === "pending")).toHaveLength(0);
    expect(outboxRows().map((r) => r["delivery_state"])).toEqual(["delivered", "delivered", "delivered"]);
  });

  // The failed single send never reaches the auto-record (the route returns on !result.ok first), so
  // it leaves NO row. Broadcast records a `failed` row for a failed recipient; the single path does
  // not, and OF-74 deliberately does not change that (see PR scope note). Pinned so a change is seen.
  it("OF-74 — a FAILED single send (session missing) leaves its row failed, never a delivered one", async () => {
    seedRig();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
       rigRepo, sessionRecords: sessionRegistry.sessionRecords,
      tmuxAdapter: mockTmux({ hasSession: () => Promise.resolve(false) }),
    });
    migrate(db, [outboxEntriesSchema, outboxOutcomeLabelSchema, nativeInboxSchema, outboxTargetNodeSchema]);
    if (!(db.prepare("PRAGMA table_info(outbox_entries)").all() as { name: string }[]).some((c) => c.name === "identity_provenance")) {
      db.exec("ALTER TABLE outbox_entries ADD COLUMN identity_provenance TEXT");
    }
    const app = createApp({ sessionTransport: transport, outboxHandler: new OutboxHandler(db) });
    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "nobody home" }),
    });
    expect(res.status).toBe(404);
    expect(outboxRows().map((row) => row["delivery_state"])).toEqual(["failed"]);
  });

  // OF-74 N2 — a submit-only send types no text (it presses Enter onto already-staged text), so the
  // route records NO outbox row for it: there is no body to attribute and nothing to settle. Pinned
  // so that dropping the `!body.submitOnly` guard (which would record a null-body row) is seen.
  it("OF-74 — a SUCCESSFUL submitOnly send (200) writes NO outbox row (no text typed, nothing to settle)", async () => {
    seedRig();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
       rigRepo, sessionRecords: sessionRegistry.sessionRecords,
      tmuxAdapter: mockTmux({ capturePaneContent: () => Promise.resolve("staged draft text\n❯ staged draft text") }),
    });
    migrate(db, [outboxEntriesSchema, outboxOutcomeLabelSchema, nativeInboxSchema, outboxTargetNodeSchema]);
    if (!(db.prepare("PRAGMA table_info(outbox_entries)").all() as { name: string }[]).some((c) => c.name === "identity_provenance")) {
      db.exec("ALTER TABLE outbox_entries ADD COLUMN identity_provenance TEXT");
    }
    const app = createApp({ sessionTransport: transport, outboxHandler: new OutboxHandler(db) });
    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "", submitOnly: true, expectedStagedText: "staged draft text" }),
    });
    const json = await res.json() as Record<string, unknown>;
    expect(res.status, JSON.stringify(json)).toBe(200);
    expect(json["ok"]).toBe(true);
    expect(json["submitOnly"]).toBe(true); // the submit-only path really ran
    expect(outboxRows()).toHaveLength(0);
  });

  it("A3 — a cross-host send records the ORIGIN triple (the derived header), never the relay's seat", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@rig-a@origin-host" }, // 3-part origin (A2/A4 carry)
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "coordinate" }),
    });
    expect(res.status).toBe(200);
    const rows = outboxRows();
    expect(rows).toHaveLength(1);
    expect(must(rows[0])["sender_session"]).toBe("orch@rig-a@origin-host"); // ORIGIN triple, not the relay
  });

  it("#131 — a send stamped with THIS daemon's own host id records the bare local sender", async () => {
    seedRig();
    const prior = getSelfHostId();
    setSelfHostId("host-self-131");
    try {
      const res = await sendApp().request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig@host-self-131" },
        body: JSON.stringify({ session: "dev-impl@my-rig", text: "loaded probe fell back" }),
      });
      expect(res.status).toBe(200);
      expect(must(outboxRows()[0])["sender_session"]).toBe("orch@my-rig");
    } finally { setSelfHostId(prior); }
  });

  // Was: "a REFUSED send writes NO outbox row". The refusal class is RULED DELETED
  // (PM (A), 2026-08-11) — a disagreeing body claim is superseded, not refused — so
  // the send now DELIVERS and the row records the wire identity. What this pin is
  // for is unchanged: the body claim must never reach the ledger.
  it("A3 — a send whose body actor differs is DELIVERED, and the outbox row carries the HEADER identity", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hi", actorSession: "mallory@my-rig" }),
    });
    expect(res.status).toBe(200);
    const rows = outboxRows();
    expect(rows).toHaveLength(1);
    expect(must(rows[0])["sender_session"]).toBe("orch@my-rig");
    expect(must(rows[0])["sender_session"]).not.toContain("mallory");
  });

  // 5.1 RELEASE BLOCKER (L5 leg A3, reproduced at route level): 51-09 appended the
  // origin host to the transport identity, so the header carries a TRIPLE while the
  // body still carries the PAIR. Those values do NOT disagree — the triple is the
  // same actor with its origin added — but a literal string comparison read it as a
  // mismatch and 409'd the first real cross-host send at the SAME SHA.
  it("L5 A3 — header TRIPLE + body PAIR delivers, and records the WIRE identity (not the body claim)", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch-main@rig-a@host-a16b0df1" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "cross-host probe", actorSession: "orch-main@rig-a" }),
    });
    expect(res.status).toBe(200); // was 409 identity_mismatch — the release blocker
    const rows = outboxRows();
    expect(rows).toHaveLength(1);
    // provenance unchanged: the WIRE decides the actor and the body never does. If the
    // body PAIR leaked into the recorded sender, deleting the guard would be wrong.
    expect(must(rows[0])["sender_session"]).toBe("orch-main@rig-a@host-a16b0df1");
    expect(must(rows[0])["sender_session"]).not.toBe("orch-main@rig-a");
  });

  it("L5 A3 — a body claim naming a DIFFERENT actor is SUPERSEDED, never trusted, and never refuses", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hi", actorSession: "mallory@my-rig" }),
    });
    expect(res.status).toBe(200);
    const rows = outboxRows();
    expect(rows).toHaveLength(1);
    expect(must(rows[0])["sender_session"]).toBe("orch@my-rig"); // wire wins
    expect(must(rows[0])["sender_session"]).not.toContain("mallory"); // body DISCARDED, not recorded
  });

  it("A3 — a header-LESS send (no derived actor) has its row too, marked as a non-seat shell sender (never unknown or a fabricated seat)", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" }, // no X-OpenRig-Session
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hi" }),
    });
    expect(res.status).toBe(200); // delivers (non-interactive send tolerates a null actor)
    const rows = outboxRows();
    expect(rows).toHaveLength(1);
    expect(String(must(rows[0])["sender_session"])).toMatch(/^shell:/);
    expect(must(rows[0])["sender_session"]).not.toBe("unknown");
    expect(must(rows[0])["identity_provenance"]).toBe("origin-unknown:v1");
  });

  // ── A3b (P22 follow-on, planner-ruled IN scope) — the /broadcast fan-out auto-records N rows, ONE per
  //    RESOLVED recipient (the schema's typed+indexed destination_session + per-row delivery_state is a
  //    per-recipient design; a TargetSpec would poison the typed column). Same downstream-of-derivation
  //    shape as /send. ──
  it("A3b — a broadcast auto-records N rows, one per RESOLVED recipient (sender=derived, provenance=transport:v1, destination=each session, never the TargetSpec)", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ rig: "my-rig", text: "team update" }),
    });
    expect(res.status).toBe(200);
    const rows = outboxRows();
    expect(rows).toHaveLength(2); // one per resolved recipient, NOT one broadcast row
    expect(rows.map((r) => r["destination_session"]).sort()).toEqual(["dev-impl@my-rig", "dev-qa@my-rig"]);
    for (const r of rows) {
      expect(r["sender_session"]).toBe("orch@my-rig"); // the DERIVED actor, per row
      expect(r["identity_provenance"]).toBe("transport:v1");
      expect(String(r["destination_session"])).not.toContain("rig:"); // a resolved session, never the TargetSpec
      expect(r["delivery_state"]).toBe("delivered"); // all landed (mockTmux) ⇒ per-row state
    }
  });

  it("A3b — a PARTIAL fan-out records per-row delivery_state (delivered vs failed) — the truth one row could not express", async () => {
    seedRig();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
       rigRepo, sessionRecords: sessionRegistry.sessionRecords,
      // dev-qa's pane is missing ⇒ its send fails; dev-impl lands. A partial fan-out.
      tmuxAdapter: mockTmux({ hasSession: (name: string) => Promise.resolve(name !== "dev-qa@my-rig") }),
    });
    migrate(db, [outboxEntriesSchema, outboxOutcomeLabelSchema, nativeInboxSchema, outboxTargetNodeSchema]);
    if (!(db.prepare("PRAGMA table_info(outbox_entries)").all() as { name: string }[]).some((c) => c.name === "identity_provenance")) {
      db.exec("ALTER TABLE outbox_entries ADD COLUMN identity_provenance TEXT");
    }
    const app = createApp({ sessionTransport: transport, outboxHandler: new OutboxHandler(db) });
    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ rig: "my-rig", text: "team update" }),
    });
    expect(res.status).toBe(200);
    const byDest = Object.fromEntries(outboxRows().map((r): [string, unknown] => [r["destination_session"] as string, r["delivery_state"]]));
    expect(byDest["dev-impl@my-rig"]).toBe("delivered");
    expect(byDest["dev-qa@my-rig"]).toBe("failed"); // per-recipient truth, not a lossy aggregate
  });

  it("native comms step 1 — a partial fan-out labels each row: the landed one send_ok, the failed one send_failed with its reason", async () => {
    seedRig();
    migrate(db, [outboxEntriesSchema, outboxOutcomeLabelSchema, nativeInboxSchema, outboxTargetNodeSchema]);
    if (!(db.prepare("PRAGMA table_info(outbox_entries)").all() as { name: string }[]).some((c) => c.name === "identity_provenance")) {
      db.exec("ALTER TABLE outbox_entries ADD COLUMN identity_provenance TEXT");
    }
    migrate(db, [outboxOutcomeLabelSchema]);
    // workspaces-pocg.17: the ports are built when the transport is (the handler reads the outbox's columns then), so the schema must be complete first; the
    // transport used to build a fresh handler per call, after these migrations. Startup builds everything after all migrations, as here.
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
       rigRepo, sessionRecords: sessionRegistry.sessionRecords,
      tmuxAdapter: mockTmux({ hasSession: (name: string) => Promise.resolve(name !== "dev-qa@my-rig") }),
    });
    const app = createApp({ sessionTransport: transport, outboxHandler: new OutboxHandler(db) });
    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ rig: "my-rig", text: "team update" }),
    });
    expect(res.status).toBe(200);
    const results = ((await res.json()) as { results: { sessionName: string; reason?: string }[] }).results;
    const qaReason = results.find((r) => r.sessionName === "dev-qa@my-rig")?.reason;
    expect(qaReason).toBeTruthy(); // positive control: the failed recipient reported a reason code to carry
    const byDest = Object.fromEntries(outboxRows().map((r): [string, unknown[]] => [r["destination_session"] as string, [r["delivery_path"], r["ack_evidence"], r["ack_detail"]]]));
    expect(byDest["dev-impl@my-rig"]).toEqual(["tmux", "send_ok", null]);
    expect(byDest["dev-qa@my-rig"]).toEqual(["tmux", "send_failed", qaReason]);
  });

  // Same conversion on the fan-out path (the second deleted guard, transport.ts:223).
  it("A3b — a broadcast whose body actor differs is DELIVERED, and every row carries the HEADER identity", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ rig: "my-rig", text: "hi", actorSession: "mallory@my-rig" }),
    });
    expect(res.status).toBe(200);
    const rows = outboxRows();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row["sender_session"]).toBe("orch@my-rig");
      expect(row["sender_session"]).not.toContain("mallory");
    }
  });

  it("A3b — a header-LESS broadcast has a row per recipient, marked as a non-seat shell sender", async () => {
    seedRig();
    const res = await sendApp().request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rig: "my-rig", text: "hi" }),
    });
    expect(res.status).toBe(200);
    const rows = outboxRows();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(String(row["sender_session"])).toMatch(/^shell:/);
      expect(row["sender_session"]).not.toBe("unknown");
      expect(row["identity_provenance"]).toBe("origin-unknown:v1");
    }
  });

  // OPR.99.0.6.3 — the additive outcome field auto-surfaces through the
  // c.json(result) passthrough; failure HTTP mapping unchanged.
  it("POST /send with verify surfaces the outcome field in the JSON response (passthrough)", async () => {
    seedRig();
    // Pre-existing pane content means the post-capture cannot re-confirm:
    // the redraw-race middle outcome.
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve("idle\nhello\n❯ "),
    });
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello", verify: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TransportJson;
    expect(body.ok).toBe(true);
    expect(body.verified).toBe(false);
    expect(body.outcome).toBe("rendered-unconfirmed");
  });

  it("POST /send verify failure stays HTTP-error-distinct from the middle outcome (discriminator)", async () => {
    seedRig();
    const tmux = mockTmux({
      sendKeys: () => Promise.resolve({ ok: false as const, code: "session_not_found", message: "session died" }),
    });
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello", verify: true }),
    });
    // submit_failed maps to 502 (unchanged); the middle outcome above is 200.
    expect(res.status).toBe(502);
    const body = (await res.json()) as TransportJson;
    expect(body.ok).toBe(false);
    expect(body.reason).toBe("submit_failed");
    expect(body.outcome).toBe("failed");
  });

  it.each(["different body", "different long tail", "wrapped full", "wrapped wrong tail", "suffix same line", "suffix next line", "agent reply", "plain assistant output", "thinking before framed composer", "quoted reply", "unsent input", "submitted transcript"])(
    "POST /send verifies submitted message identity: %s",
    async (mode) => {
      seedRig();
      const text = "From: sender-agent@demo\nTo: dev-impl@my-rig\nSent: 10-11 05:00Z\n---\nPlease check this task.";
      const message = ["different long tail", "wrapped full", "wrapped wrong tail"].includes(mode) ? text.replace("Please check this task.",
        "A shared opening longer than forty characters belongs to both messages. Requested tail.") : text;
      const rendered = "❯ " + message.split("\n").join("\n  ");
      const wrapped = rendered.replace("belongs to both", "belongs to\n  both");
      const expectedVerified = ["submitted transcript", "wrapped full", "agent reply", "plain assistant output", "thinking before framed composer"].includes(mode);
      let submitted = false;
      const tmux = mockTmux({
        get submitInput() { return submitAlias(this); },
        sendKeys: () => { submitted = true; return Promise.resolve({ ok: true }); },
        capturePaneContent: () => Promise.resolve().then(() => !submitted ? "idle\n❯ "
          : mode === "unsent input"
            ? "────────────────────\n" + rendered + "\n────────────────────\n? for shortcuts"
            : mode === "thinking before framed composer"
              ? rendered + "\n\n✻ Thinking… (esc to interrupt)\n\n────────────────────\n❯ \n────────────────────\n? for shortcuts"
            : (mode === "different body" ? rendered.replace("this task", "a different task")
              : mode === "different long tail" ? rendered.replace("Requested tail.", "Other tail.")
              : mode === "wrapped wrong tail" ? wrapped.replace("Requested tail.", "Other tail.")
              : mode === "wrapped full" ? wrapped
              : mode === "suffix same line" ? rendered + " Extra body."
              : mode === "suffix next line" ? rendered + "\n  Extra body."
              : mode === "agent reply" ? rendered + "\n⏺ Agent reply"
              : mode === "plain assistant output" ? rendered.replace(/^❯/, "›") + "\nAssistant output without a role glyph"
              : mode === "quoted reply" ? rendered + "\n  ⏺ extra quoted body" : rendered) + "\n❯ "),
      });
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux, sleep: () => Promise.resolve(undefined) });
      const res = await createApp({ sessionTransport: transport }).request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: "dev-impl@my-rig", text: message, verify: true }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, verified: expectedVerified,
        outcome: expectedVerified ? "delivered" : "rendered-unconfirmed" });
    },
  );

  it("POST /send to a mid-work pane returns 200 and DELIVERS with a non-blocking advisory (OPR.0.4.3.28 fast-follow — mid_work downgraded)", async () => {
    seedRig();
    const tmux = mockTmux({
      capturePaneContent: () => Promise.resolve("Working on task...\n⠋ Processing\nesc to interrupt"),
    });
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TransportJson;
    expect(body.ok).toBe(true);
    expect(body.warning).toContain("mid-task");
  });

  // OPR.0.4.1.10 — prompt/permission guard surfaces through the route as 409 target_needs_input.
  it("POST /send to an interactive prompt returns 409 target_needs_input (default, no override)", async () => {
    seedRig();
    const tmux = mockTmux({ capturePaneContent: () => Promise.resolve("❯ 1. Authorize\n  2. Hold") });
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });
    const res = await app.request("/api/transport/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "stand down" }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as TransportJson).reason).toBe("target_needs_input");
  });

  // OPR.0.4.1.10 — the route rejects contradictory / unauditable override requests before transport.
  it("POST /send rejects --dangerously-interact + --wait-for-idle with 400", async () => {
    seedRig();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: mockTmux() });
    const app = createApp({ sessionTransport: transport });
    const res = await app.request("/api/transport/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "x", dangerouslyInteract: true, reason: "y", waitForIdleMs: 1000 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, reason: "invalid_dangerously_interact", error: "--dangerously-interact cannot be combined with --wait-for-idle. No text was sent." });
  });

  it("keeps the interaction/wait refusal ahead of missing reason and invalid wait", async () => {
    seedRig();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: mockTmux() });
    const res = await createApp({ sessionTransport: transport }).request("/api/transport/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "x", dangerouslyInteract: true, force: true, waitForIdleMs: 0 }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ ok: false, reason: "invalid_dangerously_interact", error: "--dangerously-interact cannot be combined with --wait-for-idle. No text was sent." });
  });

  it("POST /broadcast refuses contradictory interaction and wait options before delivery", async () => {
    seedRig();
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: mockTmux({ sendText, sendKeys }) });
    const app = createApp({ sessionTransport: transport });
    const res = await app.request("/api/transport/broadcast", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessions: ["dev-impl@my-rig", "dev-qa@my-rig"], text: "x", dangerouslyInteract: true, reason: "y", waitForIdleMs: 1000 }),
    });
    const body = await res.json() as TransportJson;
    expect(res.status).toBe(400);
    expect(body).toMatchObject({ ok: false, reason: "invalid_dangerously_interact", error: "--dangerously-interact cannot be combined with --wait-for-idle. No text was sent." });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("POST /send rejects --dangerously-interact without a reason with 400", async () => {
    seedRig();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: mockTmux() });
    const app = createApp({ sessionTransport: transport });
    const res = await app.request("/api/transport/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "x", dangerouslyInteract: true }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as TransportJson).reason).toBe("dangerously_interact_requires_reason");
  });

  it("reports an unconfirmed prompt for a bare Enter as a target-state refusal", async () => {
    seedRig();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: mockTmux() });
    const res = await createApp({ sessionTransport: transport }).request("/api/transport/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "\r", dangerouslyInteract: true, reason: "select prompt" }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as TransportJson).reason).toBe("target_needs_input_unconfirmed");
  });

  it("routes a bare Enter to the named Codex prompt through the real transport", async () => {
    seedRig();
    const sendKeys = vi.fn(() => Promise.resolve({ ok: true as const }));
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({ sendKeys, sendText, capturePaneContent: () => Promise.resolve("Hooks need review\n› 1. Review hooks\n  2. Trust all and continue") });
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const agentActivityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(), rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux, eventBus, agentActivityStore });
    const res = await createApp({ sessionTransport: transport }).request("/api/transport/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-qa@my-rig", text: "\r", dangerouslyInteract: true, reason: "review prompt" }),
    });
    expect(res.status).toBe(200);
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).toHaveBeenCalledExactlyOnceWith("dev-qa@my-rig", ["Enter"], undefined, { blocked: "allow" });
    const rows = db.prepare("SELECT payload FROM events WHERE type = 'transport.prompt_override'").all() as { payload: string }[];
    expect(rows).toHaveLength(1);
    expect(JSON.parse(must(rows[0]).payload)).toMatchObject({ sessionName: "dev-qa@my-rig", overrideReason: "review prompt" });
  });

  it("OF-148: POST /send with a paste-end sequence in the text returns 400 paste_terminator_in_text and sends nothing", async () => {
    seedRig();
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: mockTmux({ sendText }) });
    const app = createApp({ sessionTransport: transport });
    const res = await app.request("/api/transport/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "run\u001b[201~ this" }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as TransportJson).reason).toBe("paste_terminator_in_text");
    expect(sendText).not.toHaveBeenCalled();
  });

  // ── OF-160 (z5): every send refusal is a deliberate 4xx, never the 500 fallback. The rule the
  //    neighbouring rows follow: request-formation problems are 400 (paste_terminator_in_text,
  //    invalid_wait_for_idle, …), target-STATE refusals are 409 (target_needs_input,
  //    target_activity_unknown, …). The three unmapped reasons below are all target-state refusals.

  function seedRunnerSeat() {
    const { rig } = seedRig();
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev.fixture"), { role: "worker", runtime: "fixture" });
    const sess = sessionRegistry.registerSession(node.id, mintSessionName("dev-fixture@my-rig"));
    forceSessionStatus(sessionRegistry, sess.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { tmuxSession: "dev-fixture@my-rig" });
  }

  const runnerAnswer = (state: AgentActivity["state"], reason: string): AgentActivity =>
    ({ state, reason, evidenceSource: "runtime_hook", sampledAt: parseInstant("2026-10-28T00:00:00.000Z"), evidence: null });

  function runnerSource(answer: AgentActivity): RunnerSendReadinessSource {
    return { runtimes: new Set(["fixture"]), ask: () => Promise.resolve(answer) };
  }

  function runnerTransport(tmux: TmuxAdapter, source: RunnerSendReadinessSource): SessionTransport {
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    return new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),  seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux, eventBus,
      agentActivityStore: new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus }), runnerSendReadiness: source });
  }

  it("OF-160: POST /send refused for a runner seat's needs-input override returns 409 runner_input_no_override, not 500", async () => {
    seedRunnerSeat();
    const tmux = mockTmux({ getPaneCommand: () => Promise.resolve("node"), capturePaneContent: () => Promise.resolve("Do you want to proceed?") });
    const app = createApp({ sessionTransport: runnerTransport(tmux, runnerSource(runnerAnswer("needs_input", "runner_message_held"))) });
    const res = await app.request("/api/transport/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-fixture@my-rig", text: "1", dangerouslyInteract: true, reason: "drive it" }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as TransportJson;
    expect(body.reason).toBe("runner_input_no_override");
    expect(body.sent).toBe(false);
  });

  it("OF-160: POST /send to a runner seat with an unobservable pane foreground returns 409 target_runner_unverified, not 500", async () => {
    seedRunnerSeat();
    const tmux = mockTmux({ getPaneCommand: () => Promise.resolve(null) });
    const app = createApp({ sessionTransport: runnerTransport(tmux, runnerSource(runnerAnswer("idle", "runner_idle"))) });
    const res = await app.request("/api/transport/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-fixture@my-rig", text: "hello" }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as TransportJson;
    expect(body.reason).toBe("target_runner_unverified");
    expect(body.sent).toBe(false);
  });

  it("OF-160: POST /send to a non-Claude runtime seat showing a shell returns 409 target_runtime_unverified, not 500", async () => {
    seedRig();
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({ sendText, getPaneCommand: () => Promise.resolve("zsh") });
    const app = createApp({ sessionTransport: new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux }) });
    const res = await app.request("/api/transport/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-qa@my-rig", text: "hello" }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as TransportJson;
    expect(body.reason).toBe("target_runtime_unverified");
    expect(body.sent).toBe(false);
    expect(sendText).not.toHaveBeenCalled();
  });

  // OF-160-F2 (z5 review nit): target_runtime_conflict (binding change detected before/after the
  // paste, session-transport.ts:1762) is a target-state refusal and belongs at 409 with its
  // neighbours, never the 500 fallback.
  it("OF-160-F2: POST /send refused when the recipient binding changes mid-wait returns 409 target_runtime_conflict, not 500", async () => {
    const { node1 } = seedRig();
    const IDLE_PANE = "› Use /skills to list available skills\n\n  gpt-5.5 high · Context [████ ] · ~/code/projects/openrig";
    let captured = false;
    const sendText = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({
      sendText,
      capturePaneContent: () => Promise.resolve().then(() => {
        if (!captured) { captured = true; throw new Error("capture unavailable"); }
        return IDLE_PANE;
      }),
    });
    // The binding flips during the first idle-wait poll: the pre-paste recipient check must refuse.
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux,
      waitForIdlePollMs: 10,
      sleep: () => { seedSeatBinding(sessionRegistry, node1.id, { tmuxPane: "%rebound" });  return Promise.resolve(); } });
    const res = await createApp({ sessionTransport: transport }).request("/api/transport/send", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello", waitForIdleMs: 50 }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as TransportJson;
    expect(body.reason).toBe("target_runtime_conflict");
    expect(body.sent).toBe(false);
    expect(sendText).not.toHaveBeenCalled();
  });

  it("POST /send with waitForIdleMs waits for idle and returns activity evidence", async () => {
    seedRig();
    let captureCount = 0;
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const tmux = mockTmux({
      capturePaneContent: () => {
        captureCount++;
        return Promise.resolve(captureCount === 1
          ? "Working on task...\n⠋ Processing\nesc to interrupt"
          : "› Use /skills to list available skills\n\n  gpt-5.5 high · Context [████ ] · ~/code/projects/openrig");
      },
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: sendTextSpy,
    });
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),

      rigRepo,
      sessionRecords: sessionRegistry.sessionRecords,
      tmuxAdapter: tmux,
      sleep: () => Promise.resolve(undefined),
      waitForIdlePollMs: 1,
    });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello", waitForIdleMs: 50 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TransportJson;
    expect(body.ok).toBe(true);
    expect(body.sent).toBe(true);
    expect(body.attempts).toBe(2);
    expect(body.activity.state).toBe("idle");
    expect(sendTextSpy).toHaveBeenCalledWith("dev-impl@my-rig", "hello");
  });

  it("POST /send rejects force with waitForIdleMs before sending", async () => {
    seedRig();
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),

      rigRepo,
      sessionRecords: sessionRegistry.sessionRecords,
      tmuxAdapter: mockTmux({ sendText: sendTextSpy }),
    });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello", force: true, waitForIdleMs: 50 }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as TransportJson;
    expect(body.reason).toBe("invalid_wait_for_idle");
    expect(sendTextSpy).not.toHaveBeenCalled();
  });

  it("POST /send maps wait timeout to 409 without sending text", async () => {
    seedRig();
    // Keep a real scheduling delay while the deadline clock and timers stay controlled.
    const wallSetTimeout = setTimeout;
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
      const sleep = vi.fn(() => { vi.setSystemTime(Date.now() + 2); return Promise.resolve(); });
      const tmux = mockTmux({
        capturePaneContent: async () => {
          await new Promise<void>((resolve) => wallSetTimeout(resolve, 20));
          return "Working on task...\n⠋ Processing\nesc to interrupt";
        },
        get sendMessage() { return senderAlias(this, "sendText"); },
        sendText: sendTextSpy,
      });
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: { nowMs: () => Date.now() }, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),

        rigRepo,
        sessionRecords: sessionRegistry.sessionRecords,
        tmuxAdapter: tmux,
        sleep,
        waitForIdlePollMs: 1,
      });
      const app = createApp({ sessionTransport: transport });

      const res = await app.request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello", waitForIdleMs: 1 }),
      });
      expect(res.status).toBe(409);
      const body = (await res.json()) as TransportJson;
      expect(body.ok).toBe(false);
      expect(body.reason).toBe("wait_for_idle_timeout");
      expect(body.sent).toBe(false);
      expect(sendTextSpy).not.toHaveBeenCalled();
      expect(sleep).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });

  it("POST /send with one session name in two live rigs of the SAME name returns 409 and sends nothing", async () => {
    const sendTextSpy = vi.fn(() => Promise.resolve({ ok: true as const }));
    for (let i = 0; i < 2; i++) {
      const rig = rigRepo.createRig("eztrack");
      const node = rigRepo.addNode(rig.id, mintLogicalId("exec.cos"), { role: "orchestrator", runtime: "claude-code" });
      sessionRegistry.registerSession(node.id, mintSessionName("exec-cos@eztrack"));
    }
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: mockTmux({ sendText: sendTextSpy }) });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "exec-cos@eztrack", text: "hello" }),
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as TransportJson).error).toContain("ambiguous");
    expect(sendTextSpy).not.toHaveBeenCalled();
  });

  it("POST /send with ambiguous session returns 409", async () => {
    // Create two rigs, both with same canonical session name
    const rig1 = rigRepo.createRig("rig-a");
    const node1 = rigRepo.addNode(rig1.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node1.id, mintSessionName("dev-impl@shared"));

    const rig2 = rigRepo.createRig("rig-b");
    const node2 = rigRepo.addNode(rig2.id, mintLogicalId("dev.impl"), { role: "worker", runtime: "claude-code" });
    sessionRegistry.registerSession(node2.id, mintSessionName("dev-impl@shared"));

    const tmux = mockTmux();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "dev-impl@shared", text: "hello" }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as TransportJson;
    expect(body.error).toContain("ambiguous");
  });

  it("POST /send to external_cli target returns 409 with honest transport guidance", async () => {
    seedExternalCliRig();
    const tmux = mockTmux();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "orch1-lead@rigged-buildout", text: "hello" }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as TransportJson;
    expect(body.reason).toBe("transport_unavailable");
    expect(body.error).toContain("external CLI");
  });

  it("POST /capture with rig targeting returns multi-session results", async () => {
    seedRig();
    const tmux = mockTmux();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/capture", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rig: "my-rig" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TransportJson;
    expect(body.results).toBeDefined();
    expect(body.results.length).toBe(2);
    expect(body.results.every((r: { ok: boolean }) => r.ok)).toBe(true);
  });

  it("POST /capture with rig targeting includes external_cli targets as explicit failures", async () => {
    seedRig();
    seedExternalCliRig();
    const tmux = mockTmux();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/capture", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rig: "rigged-buildout" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TransportJson;
    expect(body.results).toHaveLength(1);
    expect(must(body.results[0]).ok).toBe(false);
    expect(must(body.results[0]).reason).toBe("transport_unavailable");
  });

  it("POST /capture for external_cli target returns 409 with honest transport guidance", async () => {
    seedExternalCliRig();
    const tmux = mockTmux();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/capture", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ session: "orch1-lead@rigged-buildout" }),
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as TransportJson;
    expect(body.reason).toBe("transport_unavailable");
    expect(body.error).toContain("external CLI");
  });

  it("POST /broadcast without rig/pod broadcasts globally to all running sessions", async () => {
    seedRig(); // creates my-rig with dev-impl@my-rig and dev-qa@my-rig
    const tmux = mockTmux();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: "global message", force: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TransportJson;
    expect(body.total).toBe(2);
    expect(body.sent).toBe(2);
  });

  it("POST /broadcast with partial failure returns honest per-target outcomes", async () => {
    seedRig();
    let callCount = 0;
    const tmux = mockTmux({
      hasSession: () => Promise.resolve(true),
      sendText: () => Promise.resolve().then(() => {
        callCount++;
        // Second send fails
        if (callCount > 1) return { ok: false as const, code: "err", message: "failed" };
        return { ok: true as const };
      }),
      capturePaneContent: () => Promise.resolve("idle\n❯ "),
    });
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rig: "my-rig", text: "broadcast message", force: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TransportJson;
    expect(body.total).toBe(2);
    expect(body.sent).toBe(1);
    expect(body.failed).toBe(1);
  });

  // OPR.0.4.3.30 — `rig send` fan-out via /broadcast: explicit list target + per-recipient envelope.
  // CONTRACT CHANGE (ruling 03c35295, review-visible): a `sessions` multi-send now renders the FULL
  // recipient list on EVERY recipient's To line — the anti-storm behavior (each recipient sees WHO
  // ELSE got it, so it never re-forwards to peers who already have it). This SUPERSEDES the prior
  // per-recipient-isolated To (B1); the wrap is still per-recipient (own From + reply hint), only the
  // To projection changed from <that seat> to <full list>.
  it("POST /broadcast with a sessions list renders the FULL recipient list on every To (anti-storm, B1)", async () => {
    seedRig(); // dev-impl@my-rig + dev-qa@my-rig
    const delivered: string[] = [];
    const tmux = mockTmux({ sendText: (_target: string, text: string) => { delivered.push(text); return Promise.resolve({ ok: true as const }); } });
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" }, // P21: From: derives from the header
      body: JSON.stringify({
        sessions: ["dev-impl@my-rig", "dev-qa@my-rig"],
        text: "hello team",
        force: true,
        envelopeSender: "orch@my-rig",
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TransportJson;
    expect(body.total).toBe(2);
    expect(body.sent).toBe(2);
    expect(delivered).toHaveLength(2);
    // Both recipients get the SAME full-list To (WHO got it) — the anti-storm teeth.
    for (const text of delivered) {
      expect(text).toContain("To: dev-impl@my-rig, dev-qa@my-rig");
      expect(text).toContain("From: orch@my-rig"); // still per-recipient wrapped (own From + reply)
      expect(text).toContain("---\nhello team\n---");
    }
  });

  it("POST /broadcast WITHOUT envelopeSender delivers raw text to all (rig broadcast unchanged)", async () => {
    seedRig();
    const delivered: string[] = [];
    const tmux = mockTmux({ sendText: (_target: string, text: string) => { delivered.push(text); return Promise.resolve({ ok: true as const }); } });
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rig: "my-rig", text: "raw msg", force: true }),
    });
    expect(res.status).toBe(200);
    expect(delivered).toHaveLength(2);
    expect(delivered.every((t) => t === "raw msg")).toBe(true);
    expect(delivered.some((t) => t.includes("To:"))).toBe(false);
  });

  it("POST /broadcast with an unknown seat in the list rejects honestly, naming the seat", async () => {
    seedRig();
    const tmux = mockTmux();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ sessions: ["dev-impl@my-rig", "ghost@my-rig"], text: "x", force: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TransportJson;
    expect(body.total).toBe(0);
    expect(must(body.results[0]).error).toContain("ghost@my-rig");
  });

  it("POST /broadcast list: one recipient failing does NOT abort the others (independence)", async () => {
    seedRig();
    let n = 0;
    const tmux = mockTmux({
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: () => { n++; return Promise.resolve(n > 1 ? { ok: false as const, code: "e", message: "boom" } : { ok: true as const }); },
    });
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" }, // P21: From: derives from the header
      body: JSON.stringify({ sessions: ["dev-impl@my-rig", "dev-qa@my-rig"], text: "x", force: true, envelopeSender: "orch@my-rig" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TransportJson;
    expect(body.total).toBe(2);
    expect(body.sent).toBe(1);
    expect(body.failed).toBe(1);
  });

  it("POST /broadcast list keeps per-recipient send guard semantics for unknown telemetry and picker refusal", async () => {
    seedRig();
    const delivered: string[] = [];
    const tmux = mockTmux({
      capturePaneContent: (target: string) => Promise.resolve().then(() => {
        if (target === "dev-impl@my-rig") {
          return "OpenRig pane capture failed before activity could be classified";
        }
        return [
          "Would you like to run the following command?",
          "❯ 1. Yes, continue",
          "  2. No, cancel",
          "Enter to select · Esc to cancel",
        ].join("\n");
      }),
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: (target: string, text: string) => {
        delivered.push(`${target}:${text}`);
        return Promise.resolve({ ok: true as const });
      },
    });
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" }, // P21: From: derives from the header
      body: JSON.stringify({
        sessions: ["dev-impl@my-rig", "dev-qa@my-rig"],
        text: "union seam",
        envelopeSender: "orch@my-rig",
      }),
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as TransportJson;
    expect(body.total).toBe(2);
    expect(body.sent).toBe(1);
    expect(body.failed).toBe(1);

    const impl = must(body.results.find((r: { sessionName: string }) => r.sessionName === "dev-impl@my-rig"));
    const qa = must(body.results.find((r: { sessionName: string }) => r.sessionName === "dev-qa@my-rig"));
    expect(impl).toMatchObject({ ok: true, sessionName: "dev-impl@my-rig" });
    expect(impl.warning).toContain("producer-link:");
    expect(impl.warning).toContain("sent anyway (telemetry is advisory)");
    expect(qa).toMatchObject({ ok: false, sessionName: "dev-qa@my-rig", reason: "target_needs_input" });
    expect(qa.error).toContain("--dangerously-interact --reason");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]).toContain("dev-impl@my-rig:");
    expect(delivered[0]).toContain("To: dev-impl@my-rig");
  });

  it("POST /broadcast plumbs danger/reason/actorSession to EACH recipient send (per-seat, not per-batch)", async () => {
    seedRig();
    const tmux = mockTmux();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const sendSpy = vi.spyOn(transport, "send");
    const app = createApp({ sessionTransport: transport });

    await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" }, // P21: From: derives from the header
      body: JSON.stringify({
        sessions: ["dev-impl@my-rig", "dev-qa@my-rig"],
        text: "unblock please",
        dangerouslyInteract: true,
        reason: "drive the stuck prompt",
        actorSession: "orch@my-rig",
      }),
    });
    expect(sendSpy).toHaveBeenCalledTimes(2);
    for (const call of sendSpy.mock.calls) {
      expect(call[2]).toMatchObject({
        dangerouslyInteract: true,
        reason: "drive the stuck prompt",
        actorSession: "orch@my-rig",
      });
    }
  });

  it("POST /broadcast includes external_cli targets as explicit transport_unavailable failures", async () => {
    seedExternalCliRig();
    const tmux = mockTmux();
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux });
    const app = createApp({ sessionTransport: transport });

    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ rig: "rigged-buildout", text: "broadcast message", force: true }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as TransportJson;
    expect(body.total).toBe(1);
    expect(body.sent).toBe(0);
    expect(body.failed).toBe(1);
    expect(must(body.results[0]).reason).toBe("transport_unavailable");
  });

  // ── P21 I4: the rendered From: + the override audit actor derive from the transport, never the body ──
  it("P21 I4: the From: line derives from the transport header, IGNORING a forged body.envelopeSender (specimen-5 kill)", async () => {
    seedRig();
    const delivered: string[] = [];
    const tmux = mockTmux({ sendText: (_t: string, text: string) => { delivered.push(text); return Promise.resolve({ ok: true as const }); } });
    const app = createApp({ sessionTransport: new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux }) });
    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" }, // the REAL sender
      body: JSON.stringify({ sessions: ["dev-impl@my-rig"], text: "hi", force: true, envelopeSender: "pm-lead@my-rig" }), // FORGED From:
    });
    expect(res.status).toBe(200);
    for (const text of delivered) {
      expect(text).toContain("From: orch@my-rig"); // the transport identity, NOT the forged pm-lead claim
      expect(text).not.toContain("From: pm-lead@my-rig"); // the false From: the incident acted upon never renders
    }
  });

  it("P21 I4 → S2: an enveloped send with NO authenticated identity DELIVERS as unknown (still never renders an unverified From:)", async () => {
    seedRig();
    const delivered: string[] = [];
    const tmux = mockTmux({
      get sendMessage() { return senderAlias(this, "sendText"); },
      sendText: (_t: string, text: string) => { delivered.push(text); return Promise.resolve({ ok: true as const }); },
    });
    const app = createApp({ sessionTransport: new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux }) });
    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" }, // NO X-OpenRig-Session
      body: JSON.stringify({ sessions: ["dev-impl@my-rig"], text: "hi", force: true, envelopeSender: "anyone@my-rig" }),
    });
    // S2 + workspaces-utzs: delivery replaces the refusal; the specimen-5 invariant is UNCHANGED —
    // the body claim never renders, and the recipient sees a clear non-seat shell identity instead of <unknown sender>.
    expect(res.status).toBe(200);
    expect(delivered.some((t) => /From: .*a shell on /.test(t))).toBe(true);
    expect(delivered.every((t) => !t.includes("anyone@my-rig") && !t.includes("<unknown sender>"))).toBe(true);
  });

  // OF-196: Pi seats read `From: <unknown sender>` as a possible injection and loop on each other. A send from the operator's shell carries no
  // seat identity; the label is the configured operator seat, and only the label: the actor stays null and the body claim is still never rendered.
  async function noIdentityFanOut(operatorSeatName: string | undefined): Promise<{ delivered: string[]; json: Record<string, unknown> }> {
    seedRig();
    migrate(db, [outboxEntriesSchema, outboxOutcomeLabelSchema, nativeInboxSchema, outboxTargetNodeSchema]); // createFullTestDb excludes 027, as for the A3 tests above
    const delivered: string[] = [];
    const tmux = mockTmux({ sendText: (_t: string, text: string) => { delivered.push(text); return Promise.resolve({ ok: true as const }); } });
    const app = createApp({ sessionTransport: new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux }), outboxHandler: new OutboxHandler(db), operatorSeatName });
    const res = await app.request("/api/transport/broadcast", {
      method: "POST", headers: { "Content-Type": "application/json" }, // NO X-OpenRig-Session
      body: JSON.stringify({ sessions: ["dev-impl@my-rig"], text: "hi", force: true, envelopeSender: "anyone@my-rig" }),
    });
    expect(res.status).toBe(200);
    return { delivered, json: await res.json() as Record<string, unknown> };
  }

  it("OF-196 + utzs: a no-identity enveloped send carries a non-seat workspace.operator_seat_name as its shell From: and attribution, not <unknown sender> or unknown", async () => {
    const { delivered, json } = await noIdentityFanOut("openrig-23");
    expect(delivered.some((t) => /From: openrig-23 \(a shell on [^)]+\)/.test(t))).toBe(true);
    expect(delivered.every((t) => !t.includes("<unknown sender>") && !t.includes("anyone@my-rig"))).toBe(true);
    expect(json["warning"]).toEqual(expect.stringContaining("no X-OpenRig-Session header")); // the sender is still told it was unattributed
    const rows = outboxRows();
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(String(row["sender_session"])).toMatch(/^shell:openrig-23:on:/);
    }
  });

  it("OF-196: an authenticated seat is never relabelled as the operator", async () => {
    seedRig();
    const delivered: string[] = [];
    const tmux = mockTmux({ sendText: (_t: string, text: string) => { delivered.push(text); return Promise.resolve({ ok: true as const }); } });
    const app = createApp({ sessionTransport: new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux }), operatorSeatName: "operator-jim@kernel" });
    const res = await app.request("/api/transport/broadcast", {
      method: "POST", headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ sessions: ["dev-impl@my-rig"], text: "hi", force: true, envelopeSender: "x" }),
    });
    expect(res.status).toBe(200);
    expect(delivered.some((t) => t.includes("From: orch@my-rig"))).toBe(true);
    expect(delivered.every((t) => !t.includes("operator-jim@kernel"))).toBe(true);
  });

  it.each([[undefined], [""], ["   "]])("OF-196 + utzs: with the operator seat configured as %j the label falls back to standalone shell identity, never <unknown sender>", async (configured) => {
    const { delivered } = await noIdentityFanOut(configured);
    expect(delivered.some((t) => /From: .*a shell on /.test(t))).toBe(true);
    expect(delivered.every((t) => !t.includes("<unknown sender>"))).toBe(true);
  });

  it("P21 I4 → S2: --dangerously-interact with NO identity delivers; a non-needs_input target writes NO override audit row", async () => {
    seedRig();
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const app = createApp({ sessionTransport: new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),  seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: mockTmux(), eventBus, agentActivityStore: new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus }) }) });
    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" }, // NO X-OpenRig-Session
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "drive it", dangerouslyInteract: true, reason: "why" }),
    });
    // S2 (OPR.0.5.4.3): the 401 is retired. The idle target takes the normal
    // send path; the override audit exists only on the needs_input branch, so
    // no row is written here — unchanged posture, now unattributed-tolerant.
    expect(res.status).toBe(200);
    const rows = db.prepare("SELECT * FROM events WHERE type = 'transport.prompt_override'").all();
    expect(rows).toHaveLength(0);
  });

  it("P21 I4: a body actorSession that DIFFERS from the header is SUPERSEDED (no identity_mismatch refusal)", async () => {
    seedRig();
    const app = createApp({ sessionTransport: new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),  rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: mockTmux() }) });
    const res = await app.request("/api/transport/send", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
      body: JSON.stringify({ session: "dev-impl@my-rig", text: "x", actorSession: "mallory@my-rig" }),
    });
    expect(res.status).toBe(200);
    // the refusal is gone from this path entirely — not merely a different status
    expect(JSON.stringify(await res.json())).not.toContain("identity_mismatch");
  });

  // ── S2 (OPR.0.5.4.3) — unknown-sender honesty: the three attribution refusals
  // become deliver-with-honesty (enveloped renders From: unknown; the override
  // audit records a null actor; raw sends stay byte-verbatim), and the sender-
  // facing response carries the sign-it notice.
  describe("S2 — unknown-sender honesty (OPR.0.5.4.3)", () => {
    const HOSTILE_CLAIM = "pm-lead@evil-rig";
    const PICKER_PROMPT = [
      "Authorize the 0.4.0 release?",
      "",
      "❯ 1. Authorize publish → @latest (Recommended)",
      "  2. Roll back",
      "  3. Hold",
    ].join("\n");

    function spyTransportApp(opts?: { paneContent?: string }) {
      const sentTexts: { target: string; text: string }[] = [];
      const eventBus = new EventBus(new SqliteRigEventLog(db));
      const agentActivityStore = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus });
      const tmux = mockTmux({
        get sendMessage() { return senderAlias(this, "sendText"); },
        sendText: (target: string, text: string) => {
          sentTexts.push({ target, text });
          return Promise.resolve({ ok: true as const });
        },
        capturePaneContent: () => Promise.resolve(opts?.paneContent ?? "idle\n❯ "),
        getPaneCommand: () => Promise.resolve("claude"),
      });
      const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db), seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
         rigRepo, sessionRecords: sessionRegistry.sessionRecords, tmuxAdapter: tmux, eventBus, agentActivityStore,
      });
      return { app: createApp({ sessionTransport: transport }), sentTexts };
    }

    const overrideAuditRows = () =>
      (db.prepare("SELECT payload FROM events WHERE type = 'transport.prompt_override'").all() as { payload: string }[])
        .map((r) => JSON.parse(r.payload) as Record<string, unknown>);

    it("PROOF-1: enveloped broadcast with no header DELIVERS, From: is the unknown marker, hostile body claim never renders, notice in payload", async () => {
      seedRig();
      const { app, sentTexts } = spyTransportApp();
      const res = await app.request("/api/transport/broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessions: ["dev-impl@my-rig", "dev-qa@my-rig"], text: "hello team", envelopeSender: HOSTILE_CLAIM }),
      });
      expect(res.status).toBe(200); // RED at pre-fix bytes: 401 unattributable_sender
      const data = (await res.json()) as Record<string, unknown>;
      expect(data["sent"]).toBe(2);
      expect(sentTexts).toHaveLength(2);
      for (const s of sentTexts) {
        expect(s.text).toMatch(/From: .*a shell on /);
        expect(s.text).not.toContain("<unknown sender>");
        expect(s.text).not.toContain(HOSTILE_CLAIM); // specimen-5 pin: the body claim never renders
      }
      expect(String(data["warning"])).toMatch(/no way of knowing who sent|no idea who sent/i);
      expect(String(data["warning"])).toMatch(/sign/i);
    });

    it("PROOF-2: send --dangerously-interact with no header proceeds on a STAGED needs_input prompt; the audit row carries actorSession NULL", async () => {
      seedRig();
      const { app } = spyTransportApp({ paneContent: PICKER_PROMPT });
      // Positive staged-prompt evidence BEFORE the override: the default guard
      // itself detects the pending picker and refuses.
      const guard = await app.request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: "dev-impl@my-rig", text: "hi" }),
      });
      expect(guard.status).toBe(409);
      expect(((await guard.json()) as Record<string, unknown>)["reason"]).toBe("target_needs_input");

      const res = await app.request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: "dev-impl@my-rig", text: "1", dangerouslyInteract: true, reason: "S2 proof: drive the staged test prompt" }),
      });
      expect(res.status).toBe(200); // RED at pre-fix bytes: 401 unattributable_sender
      const rows = overrideAuditRows();
      expect(rows).toHaveLength(1);
      expect(must(rows[0])["actorSession"]).toBeNull();
      const warningVal = ((await res.json()) as Record<string, unknown>)["warning"];
      expect(typeof warningVal === "string" ? warningVal : "").toMatch(/sign/i);
    });

    it("PROOF-2b: broadcast --dangerously-interact with no header proceeds; per-seat audit actorSession NULL", async () => {
      seedRig();
      const { app } = spyTransportApp({ paneContent: PICKER_PROMPT });
      const res = await app.request("/api/transport/broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessions: ["dev-impl@my-rig"], text: "1", dangerouslyInteract: true, reason: "S2 proof: drive the staged test prompt" }),
      });
      expect(res.status).toBe(200); // RED at pre-fix bytes: 401 unattributable_sender
      const rows = overrideAuditRows();
      expect(rows).toHaveLength(1);
      expect(must(rows[0])["actorSession"]).toBeNull();
    });

    it("PROOF-4a: a plain unattributed send delivers BYTE-VERBATIM (no recipient-side marker) plus the response notice", async () => {
      seedRig();
      const { app, sentTexts } = spyTransportApp();
      const res = await app.request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: "dev-impl@my-rig", text: "exact bytes ✓ --- é" }),
      });
      expect(res.status).toBe(200);
      expect(must(sentTexts[0]).text).toBe("exact bytes ✓ --- é"); // raw sends are keystrokes, never mail
      const data = (await res.json()) as Record<string, unknown>;
      const warning = typeof data["warning"] === "string" ? data["warning"] : "";
      expect(warning).toMatch(/sign/i); // RED at pre-fix bytes: no notice
      expect(warning).toMatch(/no way of knowing who sent|no idea who sent/i);
    });

    it("PROOF-4b: an attributed send delivers verbatim with a runtime advisory but no unknown-sender notice", async () => {
      seedRig();
      const { app, sentTexts } = spyTransportApp();
      const res = await app.request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRig-Session": "orch@my-rig" },
        body: JSON.stringify({ session: "dev-impl@my-rig", text: "hello" }),
      });
      expect(res.status).toBe(200);
      expect(must(sentTexts[0]).text).toBe("hello");
      const data = (await res.json()) as Record<string, unknown>;
      // Sender attribution does not establish the target's native identity.
      expect(data["warning"]).toContain("runtime: Claude runtime observation or older launch binding is unavailable; delivery proceeds without verified native identity.");
      expect(String(data["warning"])).not.toMatch(/no way of knowing who sent|no idea who sent/i);
      expect(String(data["warning"])).not.toMatch(/sign/i);
    });

    it("oi4t.23.208 R40: unsigned POST /send with submitOnly=true and text absent reaches submit instead of crashing 500", async () => {
      seedRig();
      const { app } = spyTransportApp({ paneContent: "staged draft text\n❯ staged draft text" });
      const res = await app.request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: "dev-impl@my-rig", submitOnly: true, expectedStagedText: "staged draft text" }),
      });
      expect(res.status).toBe(200);
      const data = (await res.json()) as Record<string, unknown>;
      expect(data["ok"]).toBe(true);
      expect(data["submitOnly"]).toBe(true);

      const resWithOrigin = await app.request("/api/transport/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session: "dev-impl@my-rig", submitOnly: true, expectedStagedText: "staged draft text", origin: { host: "stu", sender: "unknown" } }),
      });
      expect(resWithOrigin.status).toBe(200);
      const dataWithOrigin = (await resWithOrigin.json()) as Record<string, unknown>;
      expect(dataWithOrigin["ok"]).toBe(true);
      expect(dataWithOrigin["submitOnly"]).toBe(true);
    });
  });
});
