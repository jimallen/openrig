import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
import { testSeatInventoryFacts } from "./helpers/seat-inventory-facts.js";
// The 1 Hz seat-activity sweep spawned one `tmux display-message` per seat (~85/s, 51.7% of daemon CPU at 87 seats); the
// identity sweep one getPanePid + one getPaneCommand per seat. Each sweep now reads every seat with ONE tmux call and falls
// back to the per-seat read only on a miss. Outputs must equal the per-seat path. (#161)
import { describe, it, expect, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { TmuxAdapter, type ExecFn } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { SeatActivityService } from "../src/domain/seat-activity-service.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { must } from "./helpers/must.js";

// A tmux "server": sessions (one current window each, plus an inactive one for s2) and panes.
const WINDOWS = [
  ["s1@rig", 1, 1790000100], ["s2@rig", 0, 1790000999], ["s2@rig", 1, 1790000050], ["s3@rig", 1, 0], ["s4@rig", 1, 1790000200],
] as const;
const PANES = [["%1", 4242, "node"], ["%2", 5151, "zsh"], ["%3", 0, ""], ["%4", 7777, "codex"]] as const;
const unquote = (t: string) => t.replace(/^'(.*)'$/, "$1");
function fakeExec() {
  const calls: string[] = [];
  const exec: ExecFn = vi.fn((cmd: string) => {
    calls.push(cmd);
    if (cmd.startsWith("tmux list-windows -a")) return Promise.resolve(WINDOWS.map(([s, a, t], i) => `${String(a)}|${String(t)}|@${String(i)}%${String(i)}|${s}`).join("\n") + "\n");
    if (cmd.startsWith("tmux list-panes -a")) return Promise.resolve(PANES.map(([p, pid, c]) => `${p}|${String(pid)}|${c}`).join("\n") + "\n");
    const m = /^tmux display-message -p -t (\S+) ["']#\{(\w+)\}["']$/.exec(cmd);
    if (!m) return Promise.reject(new Error(`unexpected: ${cmd}`));
    const target = unquote(must(m[1])), field = must(m[2]);
    if (field === "window_activity") { const w = WINDOWS.find(([s, a]) => s === target.replace(/^=/, "").replace(/:$/, "") && a === 1); if (!w) return Promise.reject(new Error("no session")); return Promise.resolve(`${String(w[2])}\n`); }
    const p = PANES.find(([id]) => id === target); if (!p) return Promise.reject(new Error("no pane"));
    return Promise.resolve(field === "pane_pid" ? `${String(p[1])}\n` : `${p[2]}\n`);
  });
  return { exec, calls };
}

describe("batched tmux reads", () => {
  it("readAllSessionWindowActivity equals readPaneLastActivity(<session>) for every session, in one call", async () => {
    const { exec, calls } = fakeExec(); const tmux = new TmuxAdapter(exec);
    const batch = await tmux.readAllSessionWindowActivity();
    expect(calls).toHaveLength(1);
    for (const s of ["s1@rig", "s2@rig", "s3@rig", "s4@rig"]) {
      const per = await tmux.readPaneLastActivity(s);
      expect(must(batch).get(s) ?? null, s).toBe(per);
    }
    expect(must(batch).get("s2@rig")).toBe(1790000050);   // the CURRENT window, as display-message -t <session> reads
    expect(must(batch).has("s3@rig")).toBe(false);          // 0 is not a timestamp: left out, like the per-target null
  });

  it("readAllPaneProcesses equals getPanePid/getPaneCommand for every pane, in one call", async () => {
    const { exec, calls } = fakeExec(); const tmux = new TmuxAdapter(exec);
    const batch = await tmux.readAllPaneProcesses();
    expect(calls).toHaveLength(1);
    for (const [id] of PANES) {
      const pid = await tmux.getPanePid(id), cmd = await tmux.getPaneCommand(id);
      if (pid === null) expect(must(batch).has(id), id).toBe(false);
      else expect(must(batch).get(id), id).toEqual({ pid, command: cmd });
    }
  });

  it("a tmux failure makes the batch null (callers then read per seat)", async () => {
    const tmux = new TmuxAdapter(() => Promise.reject(new Error("no server running")));
    expect(await tmux.readAllSessionWindowActivity()).toBeNull();
    expect(await tmux.readAllPaneProcesses()).toBeNull();
  });
});

function seed(db: Database.Database, seats: [string, string, string, string?][]) {
  db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1', 'rig')").run();
  for (const [node, session, pane, runtime] of seats) {
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES (?, 'rig-1', ?, ?, '/tmp')").run(node, `p.${node}`, runtime ?? "claude-code");
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status) VALUES (?, ?, ?, 'running', 'ready')").run(`s-${node}`, node, session);
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES (?, ?, 'tmux', ?, ?)").run(`b-${node}`, node, session, pane);
  }
}
const SEATS: [string, string, string, string?][] = [["n1", "s1@rig", "%1"], ["n2", "s2@rig", "%2"], ["n3", "s3@rig", "%3"], ["n4", "s4@rig", "%9"], ["n5", "gone@rig", "%5"]];
const NOW = () => new Date(1790000102 * 1000);

describe("batched tmux reads: the separator inside a session name or a command", () => {
  it("keeps a session name and a pane command that contain the field separator intact", async () => {
    const exec: ExecFn = vi.fn((cmd: string) => {
      // OF-176: the listing carries the current window and pane as its third field; the session name stays last.
      if (cmd.startsWith("tmux list-windows -a")) return Promise.resolve("1|1790000100|@1%1|odd|name@rig\n0|1790000200|@2%2|odd|name@rig\n");
      if (cmd.startsWith("tmux list-panes -a")) return Promise.resolve("%9|4242|a|b\n");
      return Promise.reject(new Error(`unexpected: ${cmd}`));
    });
    const tmux = new TmuxAdapter(exec);
    expect(await tmux.readAllSessionWindowActivity()).toEqual(new Map([["odd|name@rig", 1790000100]]));
    expect(await tmux.readAllPaneProcesses()).toEqual(new Map([["%9", { pid: 4242, command: "a|b" }]]));
  });
});

describe("SeatActivityService sweep with the batch", () => {
  async function sweep(batched: boolean) {
    const db = createFullTestDb(); seed(db, SEATS);
    const { exec, calls } = fakeExec(); const real = new TmuxAdapter(exec);
    const tmux = batched
      ? { readPaneLastActivity: (p: string) => real.readPaneLastActivity(p), readAllSessionWindowActivity: () => real.readAllSessionWindowActivity() }
      : { readPaneLastActivity: (p: string) => real.readPaneLastActivity(p) };
    const svc = new SeatActivityService({ tmux, defaultWindowSeconds: 3, clock: { now: () => c1InstantOf((NOW)()) } });
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    const out = Object.fromEntries(SEATS.map(([, s]) => [s, svc.getSeatActivity(s)]));
    db.close();
    return { out, calls };
  }

  it("same observations as the per-seat path; one tmux call plus per-seat reads only for the misses", async () => {
    const per = await sweep(false), bat = await sweep(true);
    expect(bat.out).toEqual(per.out);
    expect(per.calls).toHaveLength(5);                                   // one display-message per seat before
    expect(bat.calls.filter((c) => c.startsWith("tmux list-windows -a"))).toHaveLength(1);
    // misses fall back: s3 (no valid timestamp) and gone@rig (no such session); s1, s2, s4 come from the batch
    expect(bat.calls.filter((c) => c.startsWith("tmux display-message")).map((c) => must(must(/-t (\S+)/.exec(c))[1])).map(unquote).sort()).toEqual(["=gone@rig:", "=s3@rig:"]);
    expect(must(bat.out["s1@rig"]).isActiveWithinWindow).toBe(true);
    expect(must(bat.out["s2@rig"]).isActiveWithinWindow).toBe(false);
  });

  it("a failed batch reads every seat per target, as before", async () => {
    const db = createFullTestDb(); seed(db, SEATS);
    const { exec } = fakeExec(); const real = new TmuxAdapter(exec);
    const readPaneLastActivity = vi.fn((p: string) => real.readPaneLastActivity(p));
    const svc = new SeatActivityService({ tmux: { readPaneLastActivity, readAllSessionWindowActivity: () => Promise.resolve(null) }, defaultWindowSeconds: 3, clock: { now: () => c1InstantOf((NOW)()) } });
    await svc.pollAllRunningTmuxSeats(testSeatInventoryFacts(db));
    expect(readPaneLastActivity).toHaveBeenCalledTimes(5);
    db.close();
  });

  it("pollSeat called directly still reads per target (no stale batch)", async () => {
    const { exec, calls } = fakeExec(); const real = new TmuxAdapter(exec);
    const svc = new SeatActivityService({ tmux: { readPaneLastActivity: (p: string) => real.readPaneLastActivity(p), readAllSessionWindowActivity: () => real.readAllSessionWindowActivity() }, defaultWindowSeconds: 3, clock: { now: () => c1InstantOf((NOW)()) } });
    await svc.pollSeat("s1@rig");
    expect(calls).toEqual([expect.stringMatching(/^tmux display-message -p -t .*s1@rig/)]);
  });
});

describe("SeatIdentityReconciler with the batch", () => {
  it.each([1, 25, 100])("%i direct Claude seats use one batch and no per-seat/native reads", async count => {
    const db = createFullTestDb();
    try {
      const seats: [string, string, string][] = Array.from({ length: count }, (_, i) => [`n${String(i)}`, `s${String(i)}@rig`, `%${String(i)}`]);
      seed(db, seats);
      // Saved tokens do not turn a direct Claude label into a wrapper-probe need.
      db.prepare("UPDATE sessions SET resume_token = 'saved' WHERE node_id = 'n0'").run();
      const getPanePid = vi.fn(() => Promise.resolve(42)), getPaneCommand = vi.fn(() => Promise.resolve("claude"));
      const listPanes = vi.fn<TmuxAdapter["listPanes"]>(() => Promise.resolve([])), listProcesses = vi.fn(() => Promise.resolve([]));
      const readAllPaneProcesses = vi.fn(() => Promise.resolve(new Map(seats.map(([, , p]) => [p, { pid: 42, command: "claude" }]))));
      await new SeatIdentityReconciler({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux: { listSessions: () => Promise.resolve(seats.map(([, name]) => stubOf<Awaited<ReturnType<TmuxAdapter["listSessions"]>>[number]>({ name }))),
        getPanePid, getPaneCommand, listPanes, readAllPaneProcesses }, listProcesses }).reconcileAll();
      expect(readAllPaneProcesses).toHaveBeenCalledTimes(1);
      for (const read of [getPanePid, getPaneCommand, listPanes, listProcesses]) expect(read).not.toHaveBeenCalled();
      const store = new SqliteSeatReader(db);
      for (const [id] of seats) expect(store.identityForNode(mintNodeId(id))?.verdict).toBe("verified");
    } finally { db.close(); }
  });

  it.each(["missing", "unavailable"])("a %s batch falls back once per direct Claude pane", async kind => {
    const db = createFullTestDb();
    try {
      seed(db, [["n", "s@rig", "%1"]]);
      const getPanePid = vi.fn(() => Promise.resolve(42)), getPaneCommand = vi.fn(() => Promise.resolve("claude")), listProcesses = vi.fn(() => Promise.resolve([]));
      await new SeatIdentityReconciler({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux: { listSessions: () => Promise.resolve([stubOf<Awaited<ReturnType<TmuxAdapter["listSessions"]>>[number]>({ name: "s@rig" })]),
        getPanePid, getPaneCommand, listPanes: () => Promise.resolve([]),
        readAllPaneProcesses: () => (kind === "unavailable" ? Promise.reject(Error("unavailable")) : Promise.resolve(new Map())) }, listProcesses }).reconcileAll();
      expect(getPanePid).toHaveBeenCalledTimes(1); expect(getPaneCommand).toHaveBeenCalledTimes(1);
      expect(listProcesses).not.toHaveBeenCalled();
      expect(new SqliteSeatReader(db).identityForNode(mintNodeId("n"))?.verdict).toBe("verified");
    } finally { db.close(); }
  });

  async function reconcile(batched: boolean) {
    const db = createFullTestDb(); seed(db, SEATS.slice(0, 4));
    const { exec, calls } = fakeExec(); const real = new TmuxAdapter(exec);
    const tmux = {
      listSessions: () => Promise.resolve(["s1@rig", "s2@rig", "s3@rig", "s4@rig"].map((name) => stubOf<Awaited<ReturnType<TmuxAdapter["listSessions"]>>[number]>({ name }))),
      getPanePid: (p: string) => real.getPanePid(p), getPaneCommand: (p: string) => real.getPaneCommand(p),
      ...(batched ? { readAllPaneProcesses: () => real.readAllPaneProcesses() } : {}),
    };
    await new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, clock: { now: () => c1InstantOf((() => new Date("2026-09-30T07:00:00Z"))()) } }).reconcileAll();
    const store = new SqliteSeatReader(db);
    const out = Object.fromEntries(["n1", "n2", "n3", "n4"].map((n) => [n, store.identityForNode(mintNodeId(n))]));
    db.close();
    return { out, calls };
  }

  it("same verdicts as per-pane reads; one list-panes instead of a pid + command read per seat", async () => {
    const per = await reconcile(false), bat = await reconcile(true);
    expect(bat.out).toEqual(per.out);
    expect(per.out["n1"]?.verdict).toBe("verified");
    expect(per.out["n2"]?.verdict).toBe("mismatch");
    expect(per.out["n3"]?.verdict).toBe("pane_missing");
    expect(per.calls.filter((c) => c.startsWith("tmux display-message"))).toHaveLength(6);   // 4 pids + 2 commands (no command read once the pid is gone)
    expect(bat.calls.filter((c) => c.startsWith("tmux list-panes -a"))).toHaveLength(1);
    // only the misses (%3 without a pid, %9 unknown) are read per pane
    expect(bat.calls.filter((c) => c.startsWith("tmux display-message")).map((c) => unquote(must(must(/-t (\S+)/.exec(c))[1]))).sort()).toEqual(["%3", "%9"]);
  });
});
