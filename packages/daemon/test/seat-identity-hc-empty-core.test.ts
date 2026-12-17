import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
import { SqliteArchivedRigFacts } from "../src/adapters/sqlite-archived-rig-facts.js";
// OF-207: `seat.lost` never fired when the lost seat was the last live terminal in its hc core. The reconciler read zero live sessions as a
// transient tmux blip (`tmux_unavailable`, which `rig ps` and `rig health` do not treat as a lost seat), so a single-seat core whose one terminal
// died kept reading "unavailable" for as long as it stayed empty (240+ s measured with a real Claude seat; launching another seat flipped it to
// `session_missing` within one poll). On hc the listing throws when the core cannot be reached, so an empty listing from a core that ANSWERED is a
// fact: every running seat's terminal is gone. A tmux server with no sessions keeps the blip reading (it cannot be told from a server that has not
// started). Production entrypoint: startup.ts constructs `SeatIdentityReconciler({ db, tmux: tmuxAdapter, host: hostOfAdapter(tmuxAdapter) })` with the HcAdapter; `seat-lost-health.ts`
// (the `seat.lost` source) reads the verdict it persists through the node inventory.
import { hostOfAdapter } from "./helpers/host-environment.js";
import { afterEach, describe, expect, it } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { FakeHc, terminal } from "./helpers/hc-fake-client.js";
import { HcAdapter } from "../src/adapters/hc-adapter.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { HcUnavailableError } from "../src/adapters/hc-client.js";
import { SEAT_LABEL } from "../src/adapters/hc-host.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SeatLostHealthSource, inventoryOfLiveRigs } from "../src/domain/seat-lost-health.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { inventoryOver } from "./helpers/seat-inventory.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";

const NOW = () => new Date("2026-11-04T12:00:00.000Z");
const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function seed(runtime: string): Database.Database {
  const db = createFullTestDb(); databases.push(db);
  db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'solo-rig')").run();
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('n1', 'rig-1', 'dev.impl', ?, '/tmp')").run(runtime);
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status, created_at) VALUES ('s1', 'n1', 'dev-impl@solo-rig', 'running', 'ready', '2026-11-04 11:00:00')").run();
  db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, terminal_address) VALUES ('b1', 'n1', 'hc', 'dev-impl@solo-rig', 't7')").run();
  return db;
}

/** An hc seat host over a core that answers `terminal.list` with these terminals, or does not answer (the core is down). */
function hcHost(listing: () => ReturnType<typeof terminal>[]): HcAdapter {
  return new HcAdapter(new FakeHc({
    "terminal.list": () => ({ terminals: listing(), hidden_finished: 0 }),
    "terminal.get": () => { throw new HcUnavailableError("not asked in this test"); },
  }), { clock: systemClock, monotonicClock: nodeMonotonicClock });
}
/** OF-205 (b): a missing session is recorded when two polls in a row read it. */
const twice = async (rec: SeatIdentityReconciler) => { await rec.reconcileAll(); await rec.reconcileAll(); };
const down = (): never => { throw new HcUnavailableError("core is down"); };

describe("OF-207: the last seat terminal of an hc core", () => {
  it.each(["claude-code", "codex", "pi"])("%s: an empty listing from a core that answered is session_missing, and `seat.lost` reports it", async (runtime) => {
    const db = seed(runtime);
    await twice(new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux: hcHost(() => []), host: hostOfAdapter(hcHost(() => [])), clock: { now: () => c1InstantOf((NOW)()) } }));
    expect(new SqliteSeatReader(db).identityForNode(mintNodeId("n1"))).toMatchObject({ verdict: "pane_missing", reason: "session_missing", evidenceSource: "tmux_session" });
    const found = new SeatLostHealthSource({ inventory: () => inventoryOfLiveRigs(new SqliteArchivedRigFacts(db), inventoryOver(db)), waiting: () => null, clock: { now: () => c1InstantOf((NOW)()) } }).read();
    expect(found.flatMap((o) => (o.kind === "seat-lost" ? [o.sessionName] : []))).toEqual(["dev-impl@solo-rig"]);
    expect(found, "nothing but the seat-lost finding").toHaveLength(1);
  });

  // OF-236 c (review of207 F2): every row above has ONE seat, so a fix that only reads the empty listing as a fact for a lone seat (`seats.length < 2`) passed them.
  it.each([2, 3])("%i seats whose terminals are all gone from one empty listing: every one is session_missing, none is left tmux_unavailable", async (count) => {
    const db = seed("claude-code");
    for (let i = 2; i <= count; i++) {
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES (?, 'rig-1', ?, 'claude-code', '/tmp')").run(`n${String(i)}`, `dev.impl${String(i)}`);
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status, created_at) VALUES (?, ?, ?, 'running', 'ready', '2026-11-04 11:00:00')").run(`s${String(i)}`, `n${String(i)}`, `dev-impl${String(i)}@solo-rig`);
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, terminal_address) VALUES (?, ?, 'hc', ?, ?)").run(`b${String(i)}`, `n${String(i)}`, `dev-impl${String(i)}@solo-rig`, `t${String(i)}`);
    }
    await twice(new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux: hcHost(() => []), host: hostOfAdapter(hcHost(() => [])), clock: { now: () => c1InstantOf((NOW)()) } }));
    const store = new SqliteSeatReader(db);
    for (let i = 1; i <= count; i++) expect(store.identityForNode(mintNodeId(`n${String(i)}`)), `seat n${String(i)}`).toMatchObject({ verdict: "pane_missing", reason: "session_missing" });
    const lost = new SeatLostHealthSource({ inventory: () => inventoryOfLiveRigs(new SqliteArchivedRigFacts(db), inventoryOver(db)), waiting: () => null, clock: { now: () => c1InstantOf((NOW)()) } }).read();
    expect(lost.filter((o) => o.kind === "seat-lost"), "one seat-lost finding per seat").toHaveLength(count);
  });

  it("a terminal that is not a seat (no seat label) does not keep the seat alive: still session_missing", async () => {
    const db = seed("claude-code");
    await twice(new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux: hcHost(() => [terminal({ address: "t1", labels: {} })]), host: hostOfAdapter(hcHost(() => [terminal({ address: "t1", labels: {} })])), clock: { now: () => c1InstantOf((NOW)()) } }));
    expect(new SqliteSeatReader(db).identityForNode(mintNodeId("n1"))?.reason).toBe("session_missing");
  });

  it("a core that does not answer stays tmux_unavailable and reports no lost seat (an unreachable core never reads as gone)", async () => {
    const db = seed("claude-code");
    await new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux: hcHost(down), host: hostOfAdapter(hcHost(down)), clock: { now: () => c1InstantOf((NOW)()) } }).reconcileAll();
    expect(new SqliteSeatReader(db).identityForNode(mintNodeId("n1"))).toMatchObject({ verdict: "tmux_unavailable", reason: "tmux_unavailable" });
    expect(new SeatLostHealthSource({ inventory: () => inventoryOfLiveRigs(new SqliteArchivedRigFacts(db), inventoryOver(db)), waiting: () => null, clock: { now: () => c1InstantOf((NOW)()) } }).read()).toEqual([]);
  });

  it("a live seat terminal keeps the seat out of session_missing (positive control for the fix's branch)", async () => {
    const db = seed("claude-code");
    const live = terminal({ address: "t7", labels: { [SEAT_LABEL]: "dev-impl@solo-rig" } });
    await new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux: hcHost(() => [live]), host: hostOfAdapter(hcHost(() => [live])), clock: { now: () => c1InstantOf((NOW)()) } }).reconcileAll();
    expect(new SqliteSeatReader(db).identityForNode(mintNodeId("n1"))?.reason).not.toBe("session_missing");
  });
});
