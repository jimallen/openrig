import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
// OPR.0.4.3.19 — SeatIdentityReconciler unit tests.
//
// The reconciler owns the liveness identity verdict (the THIRD axis, orthogonal
// to slice-15's terminalActive/hasAssignedWork). It reconciles each running
// tmux-bound seat's pane PID/command against the registered binding and
// persists a durable verdict to `seat_identity_verdicts`. It reads ONLY tmux
// pane process identity — NEVER queue/classifier/hook heartbeats.

import { afterEach, describe, it, expect, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import {
  SeatIdentityReconciler,
  classifyPaneRuntimeMatch,
} from "../src/domain/seat-identity-reconciler.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { nodeId as mintNodeId } from "../src/domain/node-id.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { parseInstant } from "../src/domain/time-values.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { must } from "./helpers/must.js";

interface TmuxState {
  /** session names tmux reports as live via listSessions(). */
  sessions?: string[];
  /** pane id -> pid (null = pane gone). */
  panePid?: Record<string, number | null>;
  /** pane id -> foreground command. */
  paneCommand?: Record<string, string | null>;
  /** make listSessions throw (tmux entirely unreachable). */
  throwListSessions?: boolean;
}

function makeTmux(state: TmuxState): Pick<TmuxAdapter, "listSessions" | "getPanePid" | "getPaneCommand"> {
  return {
    listSessions: vi.fn(() => {
      if (state.throwListSessions) return Promise.reject(new Error("no server running"));
      return Promise.resolve((state.sessions ?? []).map((name) => stubOf<Awaited<ReturnType<TmuxAdapter["listSessions"]>>[number]>({ name })));
    }),
    getPanePid: vi.fn((paneId: string) =>
      Promise.resolve(state.panePid && Object.prototype.hasOwnProperty.call(state.panePid, paneId)
        ? (state.panePid[paneId] ?? null)
        : null),
    ),
    getPaneCommand: vi.fn((paneId: string) =>
      Promise.resolve(state.paneCommand && Object.prototype.hasOwnProperty.call(state.paneCommand, paneId)
        ? (state.paneCommand[paneId] ?? null)
        : null),
    ),
  };
}

function seedSeat(
  db: Database.Database,
  opts: {
    nodeId: string;
    rigId?: string;
    logicalId?: string;
    runtime?: string;
    sessionName: string;
    status?: string;
    pane?: string | null;
    attachmentType?: string;
  },
): void {
  const rigId = opts.rigId ?? "rig-1";
  const exists = db.prepare("SELECT 1 FROM rigs WHERE id = ?").get(rigId);
  if (!exists) db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(rigId, "test-rig");
  db.prepare(
    "INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES (?, ?, ?, ?, ?)",
  ).run(opts.nodeId, rigId, opts.logicalId ?? `pod.${opts.nodeId}`, opts.runtime ?? "claude-code", "/tmp");
  db.prepare(
    "INSERT INTO sessions (id, node_id, session_name, status, startup_status) VALUES (?, ?, ?, ?, ?)",
  ).run(`sess-${opts.nodeId}`, opts.nodeId, opts.sessionName, opts.status ?? "running", "ready");
  db.prepare(
    "INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES (?, ?, ?, ?, ?)",
  ).run(`bind-${opts.nodeId}`, opts.nodeId, opts.attachmentType ?? "tmux", opts.sessionName, opts.pane ?? null);
}

const NOW = () => new Date("2026-07-02T12:00:00.000Z");

describe("A3 Claude shell sampling", () => {
  const databases: Database.Database[] = [];
  afterEach(() => { for (const db of databases.splice(0)) db.close(); });

  function fixture(command = "sh", runtime = "claude-code") {
    const db = createFullTestDb(); databases.push(db);
    seedSeat(db, { nodeId: mintNodeId("n1"), sessionName: "s1@rig", pane: "%1", runtime });
    db.prepare("UPDATE sessions SET resume_token = 'saved-token'").run();
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 10 }, paneCommand: { "%1": command } });
    const rows = () => [
      { pid: 10, ppid: 1, pgid: 10, tpgid: 11, executableName: "sh", command: "sh", startedAt: "Sat Jan  1 12:00:00 2000" },
      { pid: 11, ppid: 10, pgid: 11, tpgid: 11, executableName: runtime === "codex" ? "codex" : "claude", command: runtime === "codex" ? "codex resume saved-token" : "claude --resume saved-token", startedAt: "Sat Jan  1 12:00:00 2000" },
    ];
    const listProcesses = vi.fn(() => Promise.resolve(rows()));
    const rec = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, listProcesses, clock: { now: () => c1InstantOf((NOW)()) } });
    const verdict = () => new SeededSeatIdentityStore(db).identityForNode(mintNodeId("n1"));
    return { db, tmux, rows, listProcesses, rec, verdict };
  }

  it("does not sample native processes for direct Claude, but still makes the final command/PID observations", async () => {
    const f = fixture("claude");
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("verified");
    expect(f.listProcesses).not.toHaveBeenCalled();
    expect(f.tmux.getPanePid).toHaveBeenCalledTimes(1);
    expect(f.tmux.getPaneCommand).toHaveBeenCalledTimes(2);
  });

  it("does not verify an early direct Claude label that becomes a shell; a later stable sweep recovers", async () => {
    const f = fixture();
    vi.mocked(f.tmux.getPaneCommand).mockResolvedValueOnce("claude");
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("mismatch");
    expect(f.listProcesses).not.toHaveBeenCalled();
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("verified");
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
  });

  it("uses the final direct label when an early wrapper becomes direct Claude", async () => {
    const f = fixture("claude");
    vi.mocked(f.tmux.getPaneCommand).mockResolvedValueOnce("sh");
    await f.rec.reconcileAll();
    expect(f.verdict()).toMatchObject({ verdict: "verified", evidence: { observedCommand: "claude", observedPid: 10 } });
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
    expect(f.tmux.getPaneCommand).toHaveBeenCalledTimes(2);
  });

  it.each(["null", "throw"])("keeps an unproved final shell non-green after an unavailable early read: %s", async mode => {
    const f = fixture();
    if (mode === "null") vi.mocked(f.tmux.getPaneCommand).mockResolvedValueOnce(null);
    else vi.mocked(f.tmux.getPaneCommand).mockRejectedValueOnce(new Error("unavailable"));
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("mismatch");
    expect(f.listProcesses).not.toHaveBeenCalled();
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("verified");
  });

  it.each(["null", "throw"])("keeps an unavailable final command unavailable after a successful wrapper proof: %s", async mode => {
    const f = fixture();
    vi.mocked(f.tmux.getPaneCommand).mockResolvedValueOnce("sh");
    if (mode === "null") vi.mocked(f.tmux.getPaneCommand).mockResolvedValueOnce(null);
    else vi.mocked(f.tmux.getPaneCommand).mockRejectedValueOnce(new Error("final read failed"));
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("tmux_unavailable");
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
    expect(f.tmux.getPanePid).toHaveBeenCalledTimes(3);
    expect(f.tmux.getPaneCommand).toHaveBeenCalledTimes(2);
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("verified");
  });

  it.each(["sh", "-bash", " ZSH "])("retains two native phases plus final PID/command for an exact wrapper: %s", async command => {
    const f = fixture(command);
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("verified");
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
    expect(f.tmux.getPanePid).toHaveBeenCalledTimes(3);
    expect(f.tmux.getPaneCommand).toHaveBeenCalledTimes(2);
  });

  it.each(["token", "fingerprint", "final-pid"])("does not accept changed wrapper identity: %s", async mode => {
    const f = fixture();
    if (mode === "token") f.listProcesses.mockImplementation(() => { const rows = f.rows(); must(rows[1]).command = "claude --resume different"; return Promise.resolve(rows); });
    if (mode === "fingerprint") f.listProcesses.mockResolvedValueOnce(f.rows()).mockImplementation(() => { const rows = f.rows(); must(rows[1]).startedAt = "changed"; return Promise.resolve(rows); });
    if (mode === "final-pid") vi.mocked(f.tmux.getPanePid).mockResolvedValueOnce(10).mockResolvedValueOnce(10).mockResolvedValueOnce(12);
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("mismatch");
  });

  // #1077 — launched as `--resume saved-token`, continued as `rotated-token`; the SessionStart hook
  // recorded the new id with how it began. Only a current-generation resume proves the seat.
  it.each([
    ["resume", "saved-token", "verified"],
    ["clear", null, "mismatch"],
    ["startup", null, "mismatch"],
    ["resume", "other-token", "mismatch"],
  ] as const)("a rotated stored token with source %s (replaced %s) reads %s", async (_source, rotatedFrom, expected) => {
    const f = fixture();
    // The registry records resume_rotated_from only for a resume into a new id; other sources leave it null.
    // The rotation names the process that qualified it: the pane's Claude (11).
    f.db.prepare("UPDATE sessions SET resume_token = 'rotated-token', resume_provenance = 'hook', resume_rotated_from = ?, resume_rotated_process = ?, resume_launch_process = ?")
      .run(rotatedFrom, rotatedFrom ? JSON.stringify({ pid: 11, startedAt: "Sat Jan  1 12:00:00 2000" }) : null,
        JSON.stringify({ token: "saved-token", pid: 11, startedAt: "Sat Jan  1 12:00:00 2000" }));
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe(expected);
  });

  it("does not accept a recorded resume once the stored token is an operator's", async () => {
    const f = fixture();
    f.db.prepare("UPDATE sessions SET resume_token = 'rotated-token', resume_provenance = 'operator', resume_rotated_from = 'saved-token', resume_rotated_process = ?, resume_launch_process = ?")
      .run(JSON.stringify({ pid: 11, startedAt: "Sat Jan  1 12:00:00 2000" }), JSON.stringify({ token: "saved-token", pid: 11, startedAt: "Sat Jan  1 12:00:00 2000" }));
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("mismatch");
  });

  it("leaves Codex sampling and command count unchanged", async () => {
    const f = fixture("codex", "codex");
    await f.rec.reconcileAll();
    expect(f.verdict()?.verdict).toBe("verified");
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
    expect(f.tmux.getPanePid).toHaveBeenCalledTimes(3);
    expect(f.tmux.getPaneCommand).toHaveBeenCalledTimes(1);
  });

  it("fences a stop during the early command observation before process sampling or publication", async () => {
    const f = fixture();
    let release!: () => void;
    const gate: Promise<void> = new Promise(resolve => { release = resolve; });
    vi.mocked(f.tmux.getPaneCommand).mockImplementationOnce(async () => { await gate; return "sh"; });
    const pending = f.rec.reconcileAll();
    await new Promise(resolve => setImmediate(resolve));
    f.rec.stop(); release(); await pending;
    expect(f.verdict()).toBeNull();
    expect(f.listProcesses).not.toHaveBeenCalled();
  });
});

describe("classifyPaneRuntimeMatch", () => {
  it("no command signal is never a mismatch (present pane, unknown command)", () => {
    expect(classifyPaneRuntimeMatch(null, "claude-code")).toBe("match");
  });

  it("host process `node` for a live claude seat is a MATCH (no false-mismatch)", () => {
    expect(classifyPaneRuntimeMatch("node", "claude-code")).toBe("match");
  });

  it("positive same-runtime command matches", () => {
    expect(classifyPaneRuntimeMatch("claude", "claude-code")).toBe("match");
    expect(classifyPaneRuntimeMatch("codex", "codex")).toBe("match");
  });

  it("a different agent runtime occupying the pane is a MISMATCH", () => {
    expect(classifyPaneRuntimeMatch("codex", "claude-code")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("claude", "codex")).toBe("mismatch");
  });

  it("a bare shell where an agent was expected is a MISMATCH (dead process / orphan squat)", () => {
    expect(classifyPaneRuntimeMatch("zsh", "claude-code")).toBe("mismatch");
    expect(classifyPaneRuntimeMatch("-bash", "codex")).toBe("mismatch");
  });

  it("a shell for a terminal (infrastructure) node is expected — MATCH", () => {
    expect(classifyPaneRuntimeMatch("zsh", "terminal")).toBe("match");
  });
});

describe("SeatIdentityReconciler.reconcileAll", () => {
  it("shares two native observations across wrapped Codex seats and rejects later stale or missing proof", async () => {
    const db = createFullTestDb();
    for (const n of [1, 2]) {
      seedSeat(db, { nodeId: `c${String(n)}`, sessionName: `c${String(n)}@rig`, pane: `%${String(n)}`, runtime: "codex" });
      db.prepare("UPDATE sessions SET resume_token = ? WHERE node_id = ?").run(`thread-${String(n)}`, `c${String(n)}`);
    }
    const tmux = makeTmux({ sessions: ["c1@rig", "c2@rig"], panePid: { "%1": 10, "%2": 20 }, paneCommand: { "%1": "bash", "%2": "node" } });
    const rows = [1, 2].flatMap(n => [
      { pid: n * 10, ppid: 1, pgid: n * 10, tpgid: n * 10 + 1, executableName: "bash", command: "bash", startedAt: "Sat Jan  1 12:00:00 2000" },
      { pid: n * 10 + 1, ppid: n * 10, pgid: n * 10 + 1, tpgid: n * 10 + 1, executableName: "codex", command: `codex resume thread-${String(n)}`, startedAt: "Sat Jan  1 12:00:00 2000" },
    ]);
    const listProcesses = vi.fn(() => Promise.resolve(rows));
    const rec = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, listProcesses, clock: { now: () => c1InstantOf((NOW)()) } });
    const store = new SeededSeatIdentityStore(db);
    await rec.reconcileAll();
    expect(listProcesses).toHaveBeenCalledTimes(2);
    for (const n of [1, 2]) expect(store.identityForNode(mintNodeId(`c${String(n)}`))).toMatchObject({ verdict: "verified", evidence: { observedPid: n * 10 + 1 } });

    // A reused native PID during the next sweep cannot retain the old green.
    listProcesses.mockResolvedValueOnce(rows).mockResolvedValueOnce(rows.map(r => r.pid === 11 ? { ...r, startedAt: "Sat Jan  1 12:00:01 2000" } : r));
    await rec.reconcileAll();
    expect(store.identityForNode(mintNodeId("c1"))?.verdict).toBe("mismatch");
    expect(store.identityForNode(mintNodeId("c2"))?.verdict).toBe("verified");

    db.prepare("UPDATE sessions SET resume_token = 'wrong' WHERE node_id = 'c1'").run();
    await rec.reconcileAll();
    expect(store.identityForNode(mintNodeId("c1"))?.verdict).toBe("mismatch");
    listProcesses.mockResolvedValue([]);
    await rec.reconcileAll();
    for (const n of [1, 2]) expect(store.identityForNode(mintNodeId(`c${String(n)}`))?.verdict).toBe("mismatch");
    db.close();
  });

  it("keeps fresh Codex distinct from resume, and cannot verify an unavailable pane", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: mintNodeId("c1"), sessionName: "c1@rig", pane: "%1", runtime: "codex" });
    const tmux = makeTmux({ sessions: ["c1@rig"], panePid: { "%1": 10 }, paneCommand: { "%1": "codex" } });
    const listProcesses = vi.fn(() => Promise.resolve([{ pid: 10, ppid: 1, pgid: 10, tpgid: 10, executableName: "codex", command: "codex -m configured-model", startedAt: "Sat Jan  1 12:00:00 2000" }]));
    const rec = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, listProcesses, clock: { now: () => c1InstantOf((NOW)()) } });
    await rec.reconcileAll();
    expect(new SeededSeatIdentityStore(db).identityForNode(mintNodeId("c1"))?.verdict).toBe("verified");
    vi.mocked(tmux.listSessions).mockRejectedValue(new Error("unavailable"));
    await rec.reconcileAll();
    expect(new SeededSeatIdentityStore(db).identityForNode(mintNodeId("c1"))?.verdict).toBe("mismatch");
    db.close();
  });

  it("VERIFIED — matching pane pid + command persists a verified verdict", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: mintNodeId("n1"), sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 4242 }, paneCommand: { "%1": "node" } });
    const rec = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, clock: { now: () => c1InstantOf((NOW)()) } });

    await rec.reconcileAll();

    const v = new SeededSeatIdentityStore(db).identityForNode(mintNodeId("n1"));
    expect(v?.verdict).toBe("verified");
    expect(v?.evidence.observedPid).toBe(4242);
    expect(v?.evidence.registeredPane).toBe("%1");
    expect(v?.reason).toBeNull();
    db.close();
  });

  it("MISMATCH — orphan/squat process (shell) persists a process_identity_mismatch verdict", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: mintNodeId("n1"), sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    // Same session name still live (squat), but the pane now runs a bare shell.
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 9999 }, paneCommand: { "%1": "zsh" } });
    const rec = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, clock: { now: () => c1InstantOf((NOW)()) } });

    await rec.reconcileAll();

    const v = new SeededSeatIdentityStore(db).identityForNode(mintNodeId("n1"));
    expect(v?.verdict).toBe("mismatch");
    expect(v?.reason).toBe("process_identity_mismatch");
    expect(v?.evidenceSource).toBe("pane_process");
    expect(v?.evidence.observedCommand).toBe("zsh");
    db.close();
  });

  it("PANE_MISSING (pane gone, session alive) → pane_pid_gone", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: mintNodeId("n1"), sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    // session listed live, but the registered pane no longer resolves.
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": null } });
    const rec = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, clock: { now: () => c1InstantOf((NOW)()) } });

    await rec.reconcileAll();

    const v = new SeededSeatIdentityStore(db).identityForNode(mintNodeId("n1"));
    expect(v?.verdict).toBe("pane_missing");
    expect(v?.reason).toBe("pane_pid_gone");
    expect(v?.evidenceSource).toBe("pane_process");
    db.close();
  });

  it("PANE_MISSING (session gone entirely) → session_missing", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: mintNodeId("n1"), sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    // Another session is live (tmux is up), but s1@rig is gone.
    const tmux = makeTmux({ sessions: ["other@rig"], panePid: { "%1": null } });
    const rec = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, clock: { now: () => c1InstantOf((NOW)()) } });

    await rec.reconcileAll();
    // OF-205 (b): the first poll that reads the session missing records nothing; the second one in a row does (seat-identity-missing-debounce.test.ts).
    expect(new SeededSeatIdentityStore(db).identityForNode(mintNodeId("n1"))).toBeNull();
    await rec.reconcileAll();

    const v = new SeededSeatIdentityStore(db).identityForNode(mintNodeId("n1"));
    expect(v?.verdict).toBe("pane_missing");
    expect(v?.reason).toBe("session_missing");
    expect(v?.evidenceSource).toBe("tmux_session");
    db.close();
  });

  it("NULL pane + live target → named binding_absent, not tmux_unavailable", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: mintNodeId("n1"), sessionName: "s1@rig", pane: null, runtime: "claude-code" });
    const tmux = makeTmux({ sessions: ["s1@rig"] });
    const rec = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, clock: { now: () => c1InstantOf((NOW)()) } });

    await rec.reconcileAll();

    const v = new SeededSeatIdentityStore(db).identityForNode(mintNodeId("n1"));
    expect(v?.verdict).toBe("binding_absent");
    expect(v?.reason).toBe("binding_pane_missing");
    expect(v?.evidence.registeredPane).toBeNull();
    db.close();
  });

  it("NULL pane + absent target while tmux has another session → down-ranking session_missing", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: mintNodeId("n1"), sessionName: "s1@rig", pane: null, runtime: "claude-code" });
    const tmux = makeTmux({ sessions: ["other@rig"] });
    const rec = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, clock: { now: () => c1InstantOf((NOW)()) } });

    await rec.reconcileAll();
    await rec.reconcileAll();  // OF-205 (b): two polls in a row

    const v = new SeededSeatIdentityStore(db).identityForNode(mintNodeId("n1"));
    expect(v?.verdict).toBe("pane_missing");
    expect(v?.reason).toBe("session_missing");
    expect(v?.evidence.registeredPane).toBeNull();
    db.close();
  });

  it("TMUX BLIP GUARD — listSessions throws → tmux_unavailable, never down-ranks", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: mintNodeId("n1"), sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    const tmux = makeTmux({ throwListSessions: true });
    const rec = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, clock: { now: () => c1InstantOf((NOW)()) } });

    await rec.reconcileAll();

    const v = new SeededSeatIdentityStore(db).identityForNode(mintNodeId("n1"));
    expect(v?.verdict).toBe("tmux_unavailable");
    expect(v?.reason).toBe("tmux_unavailable");
    db.close();
  });

  it("TMUX BLIP GUARD — zero live sessions while seats exist → tmux_unavailable (not session_missing for all)", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: mintNodeId("n1"), sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    const tmux = makeTmux({ sessions: [], panePid: { "%1": null } });
    const rec = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, clock: { now: () => c1InstantOf((NOW)()) } });

    await rec.reconcileAll();

    const v = new SeededSeatIdentityStore(db).identityForNode(mintNodeId("n1"));
    expect(v?.verdict).toBe("tmux_unavailable");
    db.close();
  });

  it("TMUX BLIP GUARD — zero live sessions with SEVERAL seats is tmux_unavailable for every one (OF-236 c: the guard does not depend on a lone seat)", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: mintNodeId("n1"), sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    seedSeat(db, { nodeId: mintNodeId("n2"), sessionName: "s2@rig", pane: "%2", runtime: "claude-code" });
    seedSeat(db, { nodeId: mintNodeId("n3"), sessionName: "s3@rig", pane: "%3", runtime: "claude-code" });
    const tmux = makeTmux({ sessions: [], panePid: { "%1": null, "%2": null, "%3": null } });
    const rec = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, clock: { now: () => c1InstantOf((NOW)()) } });

    await rec.reconcileAll();
    await rec.reconcileAll();

    const store = new SeededSeatIdentityStore(db);
    expect(["n1", "n2", "n3"].map((n) => store.identityForNode(mintNodeId(n))?.verdict)).toEqual(["tmux_unavailable", "tmux_unavailable", "tmux_unavailable"]);
    db.close();
  });

  it("non-running seats are pruned; only running tmux-bound seats get verdicts", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: mintNodeId("n1"), sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    seedSeat(db, { nodeId: mintNodeId("n2"), sessionName: "s2@rig", pane: "%2", runtime: "claude-code", status: "exited" });
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 1 }, paneCommand: { "%1": "node" } });
    const rec = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, clock: { now: () => c1InstantOf((NOW)()) } });

    await rec.reconcileAll();

    const store = new SeededSeatIdentityStore(db);
    expect(store.identityForNode(mintNodeId("n1"))?.verdict).toBe("verified");
    expect(store.identityForNode(mintNodeId("n2"))).toBeNull();
    db.close();
  });

  it("liveness is NOT derived from heartbeats — a dead pane stays non-green regardless of any heartbeat", async () => {
    // The reconciler never reads queue/classifier/hook state; a seat whose pane
    // is gone yields pane_missing even if (hypothetically) work/heartbeats exist.
    const db = createFullTestDb();
    seedSeat(db, { nodeId: mintNodeId("n1"), sessionName: "s1@rig", pane: "%1", runtime: "claude-code" });
    // Simulate an active queue heartbeat for the seat (must not upgrade liveness).
    db.prepare(
      "INSERT INTO queue_items (qitem_id, ts_created, ts_updated, source_session, destination_session, state, body) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("q1", "2026-07-02T12:00:00Z", "2026-07-02T12:00:00Z", "op@rig", "s1@rig", "pending", "do work");
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": null } });
    const rec = new SeatIdentityReconciler({ seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, clock: { now: () => c1InstantOf((NOW)()) } });

    await rec.reconcileAll();

    expect(new SeededSeatIdentityStore(db).identityForNode(mintNodeId("n1"))?.verdict).toBe("pane_missing");
    db.close();
  });
});

describe("seat_identity_verdicts schema (migration 046)", () => {
  it("the table exists with the expected columns", () => {
    const db = createFullTestDb();
    const cols = (db.pragma("table_info(seat_identity_verdicts)") as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(
      expect.arrayContaining([
        "node_id", "verdict", "evidence_source", "reason", "registered_pane",
        "observed_pid", "observed_command", "matched_layer", "session_name", "observed_at",
      ]),
    );
    db.close();
  });

  it("upsert is last-writer-wins per node_id", () => {
    const db = createFullTestDb();
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-1','r')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('n1','rig-1','p.n1','claude-code','/tmp')").run();
    const store = new SeededSeatIdentityStore(db);
    const base = {
      nodeId: mintNodeId("n1"),
      evidenceSource: "pane_process" as const,
      reason: null,
      evidence: { registeredPane: "%1", observedPid: 1, observedCommand: "node", matchedLayer: 1 },
      sessionName: "s1@rig",
      observedAt: parseInstant("2026-07-02T12:00:00.000Z"),
    };
    store.upsert({ ...base, verdict: "verified" });
    store.upsert({ ...base, verdict: "mismatch", reason: "process_identity_mismatch" });
    expect(store.identityForNode(mintNodeId("n1"))?.verdict).toBe("mismatch");
    expect(db.prepare("SELECT COUNT(*) c FROM seat_identity_verdicts").get()).toEqual({ c: 1 });
    db.close();
  });
});


describe("SeatIdentityReconciler — bounded polling", () => {
  it("holds one sweep through delayed listing and verdict reads, then observes a changed occupant", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const db = createFullTestDb();
    seedSeat(db, { nodeId: mintNodeId("n1"), sessionName: "s1@rig", pane: "%1" });
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 42 }, paneCommand: { "%1": "zsh" } });
    let releaseList!: () => void;
    let releaseCommand!: () => void;
    const listGate: Promise<void> = new Promise((resolve) => { releaseList = resolve; });
    const commandGate: Promise<void> = new Promise((resolve) => { releaseCommand = resolve; });
    vi.mocked(tmux.listSessions).mockImplementationOnce(async () => {
      await listGate;
      return [{ name: "s1@rig", windows: 1, created: "", attached: false }];
    });
    // This tokenless legacy fixture has no sole-pane capability, so its one
    // verdict read sees Claude during the held sweep; the next sees the shell.
    vi.mocked(tmux.getPaneCommand).mockImplementationOnce(async () => { await commandGate; return "claude"; });
    const rec = new SeatIdentityReconciler({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, listProcesses: () => Promise.resolve([]) });
    const store = new SeededSeatIdentityStore(db);
    rec.start(100);
    try {
      await vi.advanceTimersByTimeAsync(2000);
      // Twenty ticks, but the first availability read is still outstanding.
      expect(tmux.listSessions).toHaveBeenCalledTimes(1);
      expect(store.identityForNode(mintNodeId("n1"))).toBeNull();
      releaseList();
      await vi.advanceTimersByTimeAsync(1000);
      // The guard covers the whole sweep, not only its availability probe.
      expect(tmux.listSessions).toHaveBeenCalledTimes(1);
      expect(tmux.getPaneCommand).toHaveBeenCalledTimes(1);
      expect(store.identityForNode(mintNodeId("n1"))).toBeNull();
      releaseCommand();
      await new Promise((resolve) => setImmediate(resolve));
      expect(store.identityForNode(mintNodeId("n1"))?.verdict).toBe("verified");
      await vi.advanceTimersByTimeAsync(100);
      expect(tmux.listSessions).toHaveBeenCalledTimes(2);
      expect(store.identityForNode(mintNodeId("n1"))?.verdict).toBe("mismatch");
    } finally {
      rec.stop(); releaseList(); releaseCommand();
      await new Promise((resolve) => setImmediate(resolve));
      vi.useRealTimers(); db.close();
    }
  });

  it("stop/restart fences a pending native observation without releasing its flight early", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const db = createFullTestDb();
    seedSeat(db, { nodeId: mintNodeId("c1"), sessionName: "c1@rig", pane: "%1", runtime: "codex" });
    const tmux = makeTmux({ sessions: ["c1@rig"], panePid: { "%1": 10 }, paneCommand: { "%1": "codex" } });
    const rows = [{ pid: 10, ppid: 1, pgid: 10, tpgid: 10, executableName: "codex", command: "codex", startedAt: "Sat Jan  1 12:00:00 2000" }];
    let release!: () => void;
    const gate: Promise<void> = new Promise((resolve) => { release = resolve; });
    const listProcesses = vi.fn(() => Promise.resolve(rows)).mockImplementationOnce(async () => { await gate; return rows; });
    const rec = new SeatIdentityReconciler({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, listProcesses });
    const store = new SeededSeatIdentityStore(db);
    rec.start(100);
    try {
      await vi.advanceTimersByTimeAsync(100);
      expect(listProcesses).toHaveBeenCalledTimes(1);
      rec.stop(); rec.start(100);
      await vi.advanceTimersByTimeAsync(1000);
      expect(tmux.listSessions).toHaveBeenCalledTimes(1);
      release();
      await new Promise((resolve) => setImmediate(resolve));
      expect(store.identityForNode(mintNodeId("c1"))).toBeNull();
      expect(listProcesses).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(100);
      expect(listProcesses).toHaveBeenCalledTimes(3); // two fresh observations
      expect(store.identityForNode(mintNodeId("c1"))?.verdict).toBe("verified");
    } finally {
      rec.stop(); release();
      await new Promise((resolve) => setImmediate(resolve));
      vi.useRealTimers(); db.close();
    }
  });

  it("releases after availability and per-seat failures and recovers on a later sweep", async () => {
    const db = createFullTestDb();
    seedSeat(db, { nodeId: mintNodeId("n1"), sessionName: "s1@rig", pane: "%1" });
    const tmux = makeTmux({ sessions: ["s1@rig"], panePid: { "%1": 42 }, paneCommand: { "%1": "claude" } });
    vi.mocked(tmux.listSessions).mockRejectedValueOnce(new Error("unavailable"));
    vi.mocked(tmux.getPaneCommand).mockRejectedValueOnce(new Error("final pane read failed"));
    const rec = new SeatIdentityReconciler({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux });
    const store = new SeededSeatIdentityStore(db);
    try {
      await rec.reconcileAll();
      expect(store.identityForNode(mintNodeId("n1"))?.verdict).toBe("tmux_unavailable");
      await rec.reconcileAll();
      expect(store.identityForNode(mintNodeId("n1"))?.verdict).toBe("tmux_unavailable");
      await rec.reconcileAll();
      expect(store.identityForNode(mintNodeId("n1"))?.verdict).toBe("verified");
    } finally { rec.stop(); db.close(); }
  });
});
