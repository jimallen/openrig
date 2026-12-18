// @gate-subprocess-targets: none
import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
import { SqliteArchivedRigFacts } from "../src/adapters/sqlite-archived-rig-facts.js";
// OF-207 against a real private hc core: the core holds ONE seat terminal and nothing else. When that terminal ends, `seat.lost` must fire.
// (Measured at 0ef2941c with a real Claude seat: 240+ s without a finding; a second seat launched in the core flipped it within 10 s.)
import { hostOfAdapter } from "./helpers/host-environment.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { HcAdapter } from "../src/adapters/hc-adapter.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { hcTerminalName } from "../src/adapters/hc-host.js";
import type { HcTerminal } from "../src/adapters/hc-client.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SeatLostHealthSource, inventoryOfLiveRigs } from "../src/domain/seat-lost-health.js";
import { HC, PrivateCore, waitUntil } from "./helpers/hc-private-core.js";
import { MAX_LOAD_SCALE } from "./helpers/wait-timeout.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";

describe.skipIf(!HC)("seat.lost when the lost seat is the only terminal of a private hc core", () => {
  const core = new PrivateCore();
  let db: Database.Database;
  let openDb: Database.Database | undefined;
  const SEAT = "solo@of207";

  beforeAll(async () => {
    core.start();
    openDb = createFullTestDb();
    db = openDb;
    await core.runSeat(SEAT, "sleep 600");
    const t = await core.client.call<HcTerminal>("terminal.get", { terminal: hcTerminalName(SEAT) });
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'of207')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('n1', 'rig-1', 'solo.seat', 'claude-code', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status) VALUES ('s1', 'n1', ?, 'running', 'ready')").run(SEAT);
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, terminal_address) VALUES ('b1', 'n1', 'hc', ?, ?)").run(SEAT, t.address);
  }, 30_000);
  afterAll(() => { openDb?.close(); core.stop(); });

  it("a live terminal is not lost; after it ends, the next poll says session_missing and seat.lost reports it", async () => {
    const rec = new SeatIdentityReconciler({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux: new HcAdapter(core.client, { clock: systemClock, monotonicClock: nodeMonotonicClock }), host: hostOfAdapter(new HcAdapter(core.client, { clock: systemClock, monotonicClock: nodeMonotonicClock })) });
    const store = new SqliteSeatReader(db);
    const lost = () => new SeatLostHealthSource({ clock: c1SystemClock, inventory: () => inventoryOfLiveRigs(new SqliteArchivedRigFacts(db), inventoryOver(db)), waiting: () => null }).read();
    await rec.reconcileAll();
    expect(store.identityForNode(mintNodeId("n1"))?.reason).not.toBe("session_missing");
    expect(lost()).toEqual([]);

    await core.client.call("terminal.kill", { terminal: hcTerminalName(SEAT) });
    const verdict = await waitUntil(async () => { await rec.reconcileAll(); return store.identityForNode(mintNodeId("n1")); }, (v) => v?.reason === "session_missing", "session_missing");
    expect(verdict).toMatchObject({ verdict: "pane_missing", evidenceSource: "tmux_session" });
    expect(lost().flatMap((o) => (o.kind === "seat-lost" ? [o.sessionName] : []))).toEqual([SEAT]);
  }, 30_000 * MAX_LOAD_SCALE);
});
