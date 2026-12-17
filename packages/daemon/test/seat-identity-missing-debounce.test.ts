import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
import { SqliteArchivedRigFacts } from "../src/adapters/sqlite-archived-rig-facts.js";
// OF-205 (b), from the OF-200 review G3: a supported stop (`rig down`), a script-backed restart, a handover respawn or a restore ends a seat's terminal a moment
// before the session row is written. A reconcile poll inside that moment read `session_missing`, and the verdict stays until the next poll (5 s), so `rig health`
// reported a `seat.lost` (critical if messages wait) that cleared by itself. The reconciler now records a missing session only when two polls in a row read it:
// the first such read leaves the previous verdict standing. A crash is reported one poll later; it is never missed.
// Production entrypoint: startup.ts constructs the reconciler over the hc host and starts its 5 s timer; seat-lost-health.ts reads the verdict it records.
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
import { must } from "./helpers/must.js";

const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

const A = "dev-a@solo-rig";
const B = "dev-b@solo-rig";
interface Core { live: string[]; down: boolean; getBoom?: boolean }

function fixture(seatNames = [A]) {
  const db = createFullTestDb(); databases.push(db);
  db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'solo-rig')").run();
  seatNames.forEach((name, i) => {
    if (name.length <= 4) throw new Error(`invalid fixture seat name: ${name}`);
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES (?, 'rig-1', ?, 'claude-code', '/tmp')").run(`n${String(i)}`, `dev.${name.charAt(4)}`);
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status, created_at) VALUES (?, ?, ?, 'running', 'ready', '2026-11-04 11:00:00')").run(`s${String(i)}`, `n${String(i)}`, name);
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, terminal_address) VALUES (?, ?, 'hc', ?, ?)").run(`b${String(i)}`, `n${String(i)}`, name, `t${String(i + 7)}`);
  });
  const core: Core = { live: [...seatNames], down: false };
  const host = new HcAdapter(new FakeHc({
    "terminal.list": () => {
      if (core.down) throw new HcUnavailableError("core is down");
      return { terminals: core.live.map((name) => terminal({ address: `t${String(seatNames.indexOf(name) + 7)}`, labels: { [SEAT_LABEL]: name }, ...(core.getBoom ? { pid: null } : {}) })), hidden_finished: 0 };  // no pid in the listing: the seat is read one terminal at a time
    },
    "terminal.get": (params) => {
      if (core.down) throw new HcUnavailableError("core is down");
      if (core.getBoom) throw new Error("programming error in one seat's read");  // not an HcFailure: the adapter does not swallow it
      const name = seatNames.find((n) => core.live.includes(n) && params["terminal"] === `t${String(seatNames.indexOf(n) + 7)}`);
      if (!name) throw new HcUnavailableError("not asked in this test");
      return terminal({ address: params["terminal"] as string, labels: { [SEAT_LABEL]: name } });
    },
  }), { clock: systemClock, monotonicClock: nodeMonotonicClock });
  let tick = 0;
  const rec = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux: host, host: hostOfAdapter(host), clock: { now: () => c1InstantOf((() => new Date(Date.UTC(2026, 10, 4, 12, 0, 5 * tick++)))()) } });
  const store = new SqliteSeatReader(db);
  const reason = (node: string) => store.identityForNode(mintNodeId(node))?.reason ?? "(no verdict)";
  const lost = () => new SeatLostHealthSource({ inventory: () => inventoryOfLiveRigs(new SqliteArchivedRigFacts(db), inventoryOver(db)), waiting: () => null, clock: { now: () => c1InstantOf((() => new Date("2026-11-04T13:00:00Z"))()) } }).read().flatMap((o) => (o.kind === "seat-lost" ? [o.sessionName] : []));
  return { db, core, rec, store, reason, lost };
}

describe("OF-205 (b): a missing session is recorded only when two polls in a row read it", () => {
  it("a crash: the first poll that finds the terminal gone records nothing new, the second records session_missing and seat.lost reports it", async () => {
    const f = fixture();
    await f.rec.reconcileAll();
    const before = must(f.store.identityForNode(mintNodeId("n0"))).verdict;
    expect(before).not.toBe("pane_missing");
    f.core.live = [];
    await f.rec.reconcileAll();
    expect(f.store.identityForNode(mintNodeId("n0"))?.verdict, "the first read of a gone terminal leaves the previous verdict standing").toBe(before);
    expect(f.lost()).toEqual([]);
    await f.rec.reconcileAll();
    expect(f.reason("n0")).toBe("session_missing");
    expect(f.lost()).toEqual([A]);
  });

  it("a restart blip: the terminal is missing for one poll and back at the next, and no verdict ever says missing", async () => {
    const f = fixture();
    await f.rec.reconcileAll();
    f.core.live = [];
    await f.rec.reconcileAll();
    f.core.live = [A];
    await f.rec.reconcileAll();
    expect(f.reason("n0")).not.toBe("session_missing");
    f.core.live = [];
    await f.rec.reconcileAll();  // gone again: this is a first read once more, not the second of the earlier pair
    expect(f.reason("n0")).not.toBe("session_missing");
    expect(f.lost()).toEqual([]);
  });

  it("two reads must be consecutive: a poll that could not ask the core in between starts the count again", async () => {
    const f = fixture();
    await f.rec.reconcileAll();
    f.core.live = [];
    await f.rec.reconcileAll();           // first read
    f.core.down = true;
    await f.rec.reconcileAll();           // the core could not be asked: neither confirms nor refutes
    f.core.down = false;
    await f.rec.reconcileAll();           // first read again
    expect(f.reason("n0")).not.toBe("session_missing");
    await f.rec.reconcileAll();
    expect(f.reason("n0")).toBe("session_missing");
  });

  it("each seat counts on its own: one seat gone for two polls is lost while its sibling's single missed poll is not", async () => {
    const f = fixture([A, B]);
    await f.rec.reconcileAll();
    f.core.live = [B];                    // A gone
    await f.rec.reconcileAll();
    f.core.live = [];                     // B blips as A stays gone
    await f.rec.reconcileAll();
    expect(f.reason("n0"), "A: second read").toBe("session_missing");
    expect(f.reason("n1"), "B: first read").not.toBe("session_missing");
    f.core.live = [B];
    await f.rec.reconcileAll();
    expect(f.reason("n0")).toBe("session_missing");
    expect(f.reason("n1")).not.toBe("session_missing");
    expect(f.lost()).toEqual([A]);
  });

  it("a seat that never had a verdict has none after its first missing read (an absent verdict never down-ranks)", async () => {
    const f = fixture();
    f.core.live = [];
    await f.rec.reconcileAll();
    expect(f.store.identityForNode(mintNodeId("n0"))).toBeNull();
  });

  it("a missing read of one session name does not count toward another: a new session on the same node starts the count again", async () => {
    const f = fixture();
    await f.rec.reconcileAll();
    f.core.live = [];
    await f.rec.reconcileAll();           // A, first read
    f.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status, created_at) VALUES ('s9', 'n0', 'dev-a2@solo-rig', 'running', 'ready', '2026-11-04 11:30:00')").run();
    await f.rec.reconcileAll();           // dev-a2, first read
    expect(f.reason("n0")).not.toBe("session_missing");
    await f.rec.reconcileAll();
    expect(f.reason("n0")).toBe("session_missing");
  });

  // OF-236 d (review of205 F2): the per-seat catch clears the seat's first read. It is reachable (a read of one seat throws something that is not an hc failure,
  // which the adapter swallows), so it stays, and this row reaches it: without the clear, the first read made BEFORE the throw would pair with the first read
  // made AFTER it and record session_missing from two reads that were not consecutive.
  it("a seat whose read throws starts the count again: a missed poll, a throw, then a missed poll is two first reads, not a pair", async () => {
    const f = fixture();
    await f.rec.reconcileAll();
    const before = must(f.store.identityForNode(mintNodeId("n0"))).verdict;
    f.core.live = [];
    await f.rec.reconcileAll();           // first read of the missing session
    f.core.live = [A]; f.core.getBoom = true;
    await f.rec.reconcileAll();           // the seat's read throws: recorded as tmux_unavailable, the count is cleared
    expect(f.reason("n0"), "the throwing read is reached (the catch recorded it)").toBe("tmux_unavailable");
    f.core.live = []; f.core.getBoom = false;
    await f.rec.reconcileAll();           // first read again
    expect(f.reason("n0"), "one missed poll after the throw is not a second read").toBe("tmux_unavailable");
    expect(f.lost()).toEqual([]);
    await f.rec.reconcileAll();           // now two in a row
    expect(f.reason("n0")).toBe("session_missing");
    expect(before).not.toBe("pane_missing");
  });

  it("a node that stopped running forgets its first read: a restart that replaces its session row starts the count again", async () => {
    const f = fixture();
    await f.rec.reconcileAll();
    f.core.live = [];
    await f.rec.reconcileAll();           // first read
    f.db.prepare("UPDATE sessions SET status = 'exited' WHERE id = 's0'").run();
    await f.rec.reconcileAll();           // the node has no running seat now: nothing is read, and the first read is dropped
    f.db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status, created_at) VALUES ('s8', 'n0', 'dev-a@solo-rig', 'running', 'ready', '2026-11-04 11:45:00')").run();
    await f.rec.reconcileAll();           // the same name, still gone: a first read again
    expect(f.reason("n0")).not.toBe("session_missing");
    await f.rec.reconcileAll();
    expect(f.reason("n0")).toBe("session_missing");
  });
});
