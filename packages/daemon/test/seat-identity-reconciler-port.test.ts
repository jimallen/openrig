import { instantOf as c1InstantOf } from "../src/domain/time-values.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
// workspaces-pocg.10.5.1: the reconciler records what it observed through the seat context's SeatWriter, by SeatId and without a node id, and
// prunes through it. The other reconciler tests run it over the real SQLite writer; these rows pin the PORT contract against a recording writer,
// so a reconciler that wrote around the port (or leaked the persistence key through it) fails here and not only in a database comparison.
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { logicalId } from "../src/domain/logical-id.js";
import { rigId } from "../src/domain/rig-id.js";
import { seatId, type SeatIdentity } from "../src/domain/seat/seat.js";
import type { SeatWriteOutcome, SeatWriter } from "../src/domain/seat/seat-writer.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { must } from "./helpers/must.js";

const NOW = () => new Date("2026-11-24T12:00:00.000Z");
const DONE: SeatWriteOutcome = { kind: "done" };

function recordingWriter() {
  const verdicts: { id: unknown; verdict: SeatIdentity }[] = [];
  const kept: unknown[][] = [];
  const unused = () => { throw new Error("the reconciler uses only the identity verbs"); };
  const writer: SeatWriter = {
    launchFreshSession: unused, supersedeForFreshLaunch: unused, reconcileClaimedSeat: unused, recordStop: unused, recordDetached: unused, supersedeCurrent: unused, markStartup: unused, bindTo: unused, clearBinding: unused, replaceBinding: unused, rollbackLaunchAttempt: unused,
    registerOccupant: unused, detachSessionRow: unused, stopSessionRow: unused, restoreSessionRow: unused, restoreDuplicateAfterFailedKill: unused,
    // workspaces-pocg.9.25b2: the lifecycle commands, unused here.
    changeModel: unused, changeClaudeHome: unused, changeCodeMode: unused, changeEnvPassthrough: unused, changeEffort: unused, changeMcpServer: unused, applyDeclaredFields: unused, selectPermissions: unused, recordOlderSessionEnds: unused, cleanStaleOccupants: unused, recordFreshLaunch: unused, recordManagedStop: unused, recordFailedFreshLaunch: unused, recordSpecLaunchConfig: unused,
    recordIdentityVerdict: (id, verdict) => { verdicts.push({ id, verdict }); return DONE; },
    recordIdentityMismatch: unused,
    keepIdentityVerdictsOnly: (live) => { kept.push([...live]); },
  };
  return { writer, verdicts, kept };
}

function seed(db: Database.Database, node: string, rig: string, logical: string, session: string): void {
  if (!db.prepare("SELECT 1 FROM rigs WHERE id = ?").get(rig)) db.prepare("INSERT INTO rigs (id, name) VALUES (?, ?)").run(rig, `name-${rig}`);
  db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES (?, ?, ?, 'claude-code', '/tmp')").run(node, rig, logical);
  db.prepare("INSERT INTO sessions (id, node_id, session_name, status, startup_status) VALUES (?, ?, ?, 'running', 'ready')").run(`sess-${node}`, node, session);
  db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES (?, ?, 'tmux', ?, '%1')").run(`bind-${node}`, node, session);
}

describe("SeatIdentityReconciler writes through the SeatWriter port", () => {
  const databases: Database.Database[] = [];
  afterEach(() => { for (const db of databases.splice(0)) db.close(); });

  function fixture() {
    const db = createFullTestDb(); databases.push(db);
    seed(db, "N1", "RIG-A", "dev.impl", "dev-impl@rig-a");
    seed(db, "N2", "RIG-B", "dev.impl", "dev-impl@rig-b");
    const w = recordingWriter();
    // tmux entirely unreachable: every running seat is recorded as `tmux_unavailable`, with no per-seat probing to set up.
    const tmux = { listSessions: vi.fn(() => Promise.reject(new Error("no server running"))), getPanePid: vi.fn(() => Promise.resolve(null)), getPaneCommand: vi.fn(() => Promise.resolve(null)) };
    const rec = new SeatIdentityReconciler({ seatWriter: w.writer, host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, clock: { now: () => c1InstantOf((NOW)()) } });
    return { db, rec, ...w };
  }

  it("records each running seat's observation under its SeatId (rig and logical id), the same logical id in two rigs staying two seats", async () => {
    const f = fixture();
    await f.rec.reconcileAll();
    const byRig = new Map(f.verdicts.map((v) => [(v.id as { rig: string }).rig, v]));
    expect([...byRig.keys()].sort()).toEqual(["RIG-A", "RIG-B"]);
    expect(must(byRig.get("RIG-A")).id).toEqual(seatId(rigId("RIG-A"), logicalId("dev.impl")));
    expect(must(byRig.get("RIG-B")).id).toEqual(seatId(rigId("RIG-B"), logicalId("dev.impl")));
    expect(must(byRig.get("RIG-A")).verdict).toMatchObject({ verdict: "tmux_unavailable", reason: "tmux_unavailable", sessionName: "dev-impl@rig-a", observedAt: "2026-11-24T12:00:00.000Z" });
  });

  it("hands the port the seat's observation and nothing of its persistence: no node id crosses", async () => {
    const f = fixture();
    await f.rec.reconcileAll();
    expect(f.verdicts.length).toBe(2);
    for (const v of f.verdicts) expect(Object.keys(v.verdict)).not.toContain("nodeId");
    expect(JSON.stringify(f.verdicts)).not.toMatch(/"N1"|"N2"|nodeId/);
  });

  it("prunes through the port, naming every running seat as live, before it records", async () => {
    const f = fixture();
    await f.rec.reconcileAll();
    expect(f.kept).toHaveLength(1);
    expect(f.kept[0]).toEqual([seatId(rigId("RIG-A"), logicalId("dev.impl")), seatId(rigId("RIG-B"), logicalId("dev.impl"))]);
  });

  it("the timer survives a reconcileAll that rejects: the fault is logged, never an unhandled rejection (verify-screen N1)", async () => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const f = fixture();
      const logged: string[] = [];
      const failing = { ...f.writer, keepIdentityVerdictsOnly: () => { throw new Error("database is locked"); } };
      const rec = new SeatIdentityReconciler({ seatWriter: failing, host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(f.db), tmux: { listSessions: vi.fn(() => Promise.reject(new Error("no server running"))), getPanePid: vi.fn(() => Promise.resolve(null)), getPaneCommand: vi.fn(() => Promise.resolve(null)) }, clock: { now: () => c1InstantOf((NOW)()) }, log: (m) => { logged.push(m); } });
      await expect(rec.reconcileAll()).rejects.toThrow("database is locked"); // the method itself still throws
      rec.start(50);
      await vi.advanceTimersByTimeAsync(120);
      rec.stop();
      await vi.advanceTimersByTimeAsync(10);
      expect(logged.length).toBeGreaterThanOrEqual(1);
      expect(logged[0]).toContain("database is locked");
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      vi.useRealTimers();
    }
  });

  it("with no running seat it still prunes (an empty live set drops every stored observation) and records nothing", async () => {
    const f = fixture();
    f.db.prepare("UPDATE sessions SET status = 'exited'").run();
    await f.rec.reconcileAll();
    expect(f.kept).toEqual([[]]);
    expect(f.verdicts).toEqual([]);
  });
});
