// @gate-subprocess-targets: none
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
// hc-w46 (QA F2), on a PRIVATE hc core (test/hc-private-core.ts: own HOME, HC_SESSION and XDG paths): a broadcast to seats that
// report status and start no run. hc holds each such send ~5 s waiting for `working`; delivered serially, N seats took N x 5.5 s
// (QA: 3 seats 15.6 s). Delivered eight at a time, 10 seats take two waves. Measured through the REAL route (transportRoutes), the
// real SessionTransport, the real HcDelivery and a real OutboxHandler, so the outcome rows and the outbox rows are the production ones.
//
// What it shows: the wait, one result per recipient in the recipient order, one outbox row per recipient (delivered, the sender and
// body as before), and that each seat received ITS message once and only its own (the stub logs what it is typed).
//
// Not shown: real agents (the stubs only report status and echo), more than 10 seats, a host with a slow disk.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { HcAttach } from "../src/adapters/hc-attach.js";
import { HcDelivery } from "../src/adapters/hc-delivery.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { HcInput } from "../src/adapters/hc-input.js";
import { hcTerminalName } from "../src/adapters/hc-seat.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/adapters/sqlite-outbox-entries.js";
import { transportRoutes } from "../src/routes/transport.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { tmuxStub } from "./helpers/tmux-stub.js";
import { HC, PrivateCore, until } from "./hc-private-core.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { testOutboxPorts } from "./helpers/outbox-ports.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
/** A status-reporting program on a pty that starts no run: idle at rest, it echoes what it is typed and stays idle. */
const STUB = `
import os, sys, tty
log_path = sys.argv[1]
tty.setraw(0)
os.write(1, b"\\x1b[?2004h")
os.write(1, b"\\x1b]7501;state=idle:app=stub\\x1b\\\\")
os.write(1, b"READY\\r\\n")
log = open(log_path, "ab", buffering=0)
while True:
    try:
        b = os.read(0, 65536)
    except InterruptedError:
        continue
    if not b:
        break
    log.write(b.hex().encode() + b"\\n")
    os.write(1, b.replace(b"\\x1b[200~", b"").replace(b"\\x1b[201~", b"").replace(b"\\r", b"\\r\\n"))
`;
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

const N = 10;
const RIG = "bcr-rig";
const SEATS = Array.from({ length: N }, (_, i) => `s${String(i + 1).padStart(2, "0")}@${RIG}`);

describe.skipIf(!HC)("a broadcast to seats that start no run, on a private hc core", () => {
  const core = new PrivateCore("bcr");
  const attach = new HcAttach(core.socketPath);
  let db: Database.Database;
  let openDb: Database.Database | undefined;
  let app: Hono;
  let outbox: OutboxHandler;
  const logOf = (seat: string) => join(core.root, "w", `${seat.split("@").slice(0, 1).join("")}.log`);
  const typed = (seat: string) => readFileSync(logOf(seat), "utf8").split("\n").filter(Boolean).map((hex) => Buffer.from(hex, "hex").toString("latin1")).join("");

  beforeAll(async () => {
    expect(core.socketPath.startsWith(`${core.root}/`)).toBe(true);
    for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"]) expect(core.env[key]?.startsWith(`${core.root}/`)).toBe(true);
    expect(Object.keys(core.env).filter((k) => k.startsWith("HC_") && k !== "HC_SESSION")).toEqual([]);
    core.start();
    mkdirSync(join(core.root, "w"), { recursive: true });
    const stub = join(core.root, "w", "stub.py");
    writeFileSync(stub, STUB);
    openDb = createDb();
    db = openDb;
    migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(db));
    const eventBus = new EventBus(new SqliteRigEventLog(db));
    const rig = rigRepo.createRig(RIG);
    for (const seat of SEATS) {
      writeFileSync(logOf(seat), "");
      await core.client.call("terminal.run", { argv: ["python3", "-I", stub, logOf(seat)], name: hcTerminalName(seat), labels: { "openrig.seat": seat }, no_parent: true, no_notify: true, outlive_parent: true });
      const node = rigRepo.addNode(rig.id, mintLogicalId(seat.split("@").slice(0, 1).join("")), { role: "worker", runtime: "claude-code" });
      const session = sessionRegistry.registerSession(node.id, mintSessionName(seat));
      forceSessionStatus(sessionRegistry, session.id, "running");
      seedSeatBinding(sessionRegistry, node.id, { attachmentType: "hc", tmuxSession: seat });
    }
    for (const seat of SEATS) await until(async () => (await core.client.call<{ text: string }>("terminal.read", { terminal: hcTerminalName(seat) })).text, (t) => t.includes("READY"), `${seat} first paint`);
    const delivery = new HcDelivery(core.client, new HcInput(core.client, attach), { clock: systemClock });
    const transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(db), seatInventoryFacts: testSeatInventoryFacts(db),  seatWriter: new SqliteSeatWriter(db, sessionRegistry), outboxPorts: testOutboxPorts(db), host: fixedHostEnvironment(),
       rigRepo, sessionRecords: sessionRegistry.sessionRecords, agentActivityStore: new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus }), eventBus, hcDelivery: delivery, sleep: () => Promise.resolve(undefined),
      tmuxAdapter: tmuxStub({
        hasSession: () => Promise.resolve(true), probeSession: () => Promise.resolve({ state: "present" as const }),
        capturePaneContent: () => Promise.resolve("idle\n❯ "), listSessions: () => Promise.resolve([]), listWindows: () => Promise.resolve([]), listPanes: () => Promise.resolve([]),
        getPanePid: () => Promise.resolve(null), getPaneCommand: () => Promise.resolve(null),
      }),
    });
    outbox = new OutboxHandler(db);
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("sessionTransport", transport);
      c.set("outboxHandler", outbox);
      await next();
    });
    app.route("/api/transport", transportRoutes());
  }, 120_000);
  afterAll(() => { openDb?.close(); core.stop(); });

  it(`${String(N)} seats: two waves, not ${String(N)} in a row; one result and one outbox row per recipient; each seat gets the message once`, async () => {
    const started = Date.now();
    const res = await app.request("/api/transport/broadcast", {
      method: "POST",
      headers: { "content-type": "application/json", "X-OpenRig-Session": `boss@${RIG}` },
      body: JSON.stringify({ sessions: SEATS, text: "BROADCAST-BODY", envelopeSender: "ignored" }),
    });
    const elapsed = Date.now() - started;
    const body = await res.json() as { total: number; sent: number; failed: number; results: { ok: boolean; sessionName: string; outcome?: string; path?: string }[] };
    expect(res.status).toBe(200);
    // serial delivery measured ~5.5 s per seat (55 s here); eight at a time is two waves
    expect(elapsed, `took ${String(elapsed)} ms`).toBeLessThan(30_000);
    expect(elapsed, "positive control: hc really did hold the sends (this is not a no-op)").toBeGreaterThan(4_500);
    expect(body).toMatchObject({ total: N, sent: N, failed: 0 });
    expect(body.results.map((r) => r.sessionName)).toEqual(SEATS);
    expect(body.results.every((r) => r.ok && r.path === "hc")).toBe(true);

    const rows = db.prepare("SELECT destination_session AS d, sender_session AS s, body, delivery_state AS state FROM outbox_entries ORDER BY destination_session").all() as { d: string; s: string; body: string; state: string }[];
    expect(rows.map((r) => r.d)).toEqual([...SEATS].sort());
    expect(new Set(rows.map((r) => r.s))).toEqual(new Set([`boss@${RIG}`]));
    expect(rows.every((r) => r.state === "delivered" && r.body.includes("BROADCAST-BODY"))).toBe(true);

    for (const seat of SEATS) {
      const got = typed(seat);
      expect(got.split("BROADCAST-BODY").length - 1, `${seat} got its message once`).toBe(1);
      expect(got, `${seat} got the envelope with the sender`).toContain(`From: boss@${RIG}`);
      expect(got.split("From: ").length - 1, `${seat} got ONE envelope`).toBe(1);
    }
  }, 120_000);
});
