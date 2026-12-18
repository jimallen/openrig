// @gate-subprocess-targets: none
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { testSeatHistory } from "./helpers/seat-history.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
// workspaces-aykx, on a private hc core: `rig send --raw` of a slash command to a Claude Code seat reached the program with the delivery
// token line appended, so Claude Code read the token as the command's argument ("/model claude-sonnet-5-5[openrigdelivery…]" ->
// Model not found). The program here logs exactly what it is typed; the seat is a claude-code node bound to hc, through the real
// SessionTransport and HcDelivery. Nothing here reaches the account's core or the live daemon.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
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
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

/** A status-reporting program on a pty: bracketed paste on, idle at rest, echoes what it is typed, logs its stdin as hex. */
const STUB = `
import os, sys, time, tty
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
    if b"\\r" in b:
        os.write(1, b"\\x1b]7501;state=working:app=stub\\x1b\\\\")
        time.sleep(0.3)
        os.write(1, b"\\x1b]7501;state=done:app=stub\\x1b\\\\")
`;

const SEAT = "dev@aykx-rig";

describe.skipIf(!HC)("workspaces-aykx: a slash command sent to an agent seat reaches it bare", () => {
  const core = new PrivateCore("aykx");
  const attach = new HcAttach(core.socketPath);
  let db: Database.Database | undefined;
  let stdinLog: string;
  let transport: SessionTransport;

  beforeAll(async () => {
    // Preflight, before any core starts: socket, HOME and every XDG path are under this test's own root; no caller HC_* in the env.
    expect(core.socketPath.startsWith(`${core.root}/`)).toBe(true);
    for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR"]) expect(core.env[key]?.startsWith(`${core.root}/`)).toBe(true);
    expect(Object.keys(core.env).filter((k) => k.startsWith("HC_") && k !== "HC_SESSION")).toEqual([]);
    core.start();
    mkdirSync(join(core.root, "w"), { recursive: true });
    const stub = join(core.root, "w", "stub.py");
    stdinLog = join(core.root, "w", "stdin.log");
    writeFileSync(stub, STUB);
    writeFileSync(stdinLog, "");
    const address = hcTerminalName(SEAT);
    await core.client.call("terminal.run", { argv: ["python3", "-I", stub, stdinLog], name: address, labels: { "openrig.seat": SEAT }, no_parent: true, no_notify: true, outlive_parent: true });
    await until(async () => (await core.client.call<{ text: string }>("terminal.read", { terminal: address })).text, (t) => t.includes("READY"), "the stub's first paint");
    const activeDb = createDb();
    db = activeDb;
    migrate(activeDb, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(activeDb));
    const sessionRegistry = new SessionRegistry(new SqliteSessionRecords(activeDb));
    const eventBus = new EventBus(new SqliteRigEventLog(activeDb));
    const rig = rigRepo.createRig("aykx-rig");
    const node = rigRepo.addNode(rig.id, mintLogicalId("dev"), { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, mintSessionName(SEAT));
    forceSessionStatus(sessionRegistry, session.id, "running");
    seedSeatBinding(sessionRegistry, node.id, { attachmentType: "hc", tmuxSession: SEAT });
    transport = new SessionTransport({ clock: systemClock, wallClock: systemClock, waitClock: nodeMonotonicClock, seatHistory: testSeatHistory(activeDb), seatInventoryFacts: testSeatInventoryFacts(activeDb), seatWriter: new SqliteSeatWriter(activeDb, sessionRegistry), outboxPorts: testOutboxPorts(activeDb), host: fixedHostEnvironment(),
      rigRepo, sessionRecords: sessionRegistry.sessionRecords, agentActivityStore: new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(activeDb, new SqliteSessionNameLookup(activeDb)), eventBus }), eventBus,
      hcDelivery: new HcDelivery(core.client, new HcInput(core.client, attach, { deliveryTimeoutMs: 5_000 }), { clock: systemClock }),
      sleep: () => Promise.resolve(undefined),
      tmuxAdapter: tmuxStub({
        hasSession: () => Promise.resolve(true), probeSession: () => Promise.resolve({ state: "present" as const }),
        capturePaneContent: () => Promise.resolve("idle\n❯ "), listSessions: () => Promise.resolve([]), listWindows: () => Promise.resolve([]), listPanes: () => Promise.resolve([]),
        getPanePid: () => Promise.resolve(null), getPaneCommand: () => Promise.resolve(null),
      }),
    });
  });
  afterAll(() => { db?.close(); core.stop(); });

  /** Every bracketed paste the program received, in order: exactly what reached its input. The paste markers are ESC [200~ and
   *  ESC [201~; the ESC is built from its code so the pattern holds no control character. */
  const ESC = String.fromCharCode(27);
  const PASTE = new RegExp(`${ESC}\\[200~([\\s\\S]*?)${ESC}\\[201~`, "g");
  const pastes = () => [...readFileSync(stdinLog, "utf8").split("\n").filter(Boolean).map((hex) => Buffer.from(hex, "hex").toString("latin1")).join("")
    .matchAll(PASTE)].map((m) => m[1]);

  it("`/model claude-sonnet-5-5` (a --raw send, with its delivery id) reaches the program as exactly that command, no token line", async () => {
    const before = pastes().length;
    const result = await transport.send(SEAT, "/model claude-sonnet-5-5", { deliveryId: "aykx-slash-1" });
    expect(result).toMatchObject({ ok: true, path: "hc" });
    await until(() => Promise.resolve(pastes()), (p) => p.length > before, "the slash command's paste");
    expect(pastes()[before]).toBe("/model claude-sonnet-5-5");
  }, 60_000);

  it("control: an ordinary message to the same seat still carries its delivery token line", async () => {
    const before = pastes().length;
    const result = await transport.send(SEAT, "hello", { deliveryId: "aykx-plain-1" });
    expect(result).toMatchObject({ ok: true, path: "hc" });
    await until(() => Promise.resolve(pastes()), (p) => p.length > before, "the message's paste");
    expect(pastes()[before]).toMatch(/^hello\n\[openrig delivery [0-9a-f]{12}\]$/);
  }, 60_000);
});
