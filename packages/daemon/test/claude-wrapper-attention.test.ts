import { systemClock as c1SystemClock } from "../src/adapters/system-clock.js";
import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteSeatRotationStore } from "../src/adapters/sqlite-seat-attention-reconciler.js";
import { SqliteSeatIdentityRunningSeats } from "../src/adapters/sqlite-seat-identity-reconciler.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSeatReader } from "../src/adapters/sqlite-seat-reader.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { operationalLaunchArgs } from "../src/adapters/kernel-authority.js";
import type Database from "better-sqlite3";
import { Hono } from "hono";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SeatAttentionReconciler, rebindAndVerifyPaneIdentity } from "../src/domain/seat-attention-reconciler.js";
import { SeatIdentityReconciler } from "../src/domain/seat-identity-reconciler.js";
import { SeededSeatIdentityStore } from "./helpers/seeded-seat-identity-store.js";
import { verifyClaudePaneProcess, type NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { sessionAdminRoutes } from "../src/routes/sessions.js";
import { resolveIdentityVerifiedClaudeRecord } from "../src/domain/model-divergence/current-generation-record.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { forceStartupStatus } from "./helpers/force-startup-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSeatStartupFacts } from "../src/adapters/sqlite-seat-startup-facts.js";
import { SqliteSeatWriter } from "../src/adapters/sqlite-seat-writer.js";
import { seatOfNode } from "./helpers/seat-of-node.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";
import { instantOf } from "../src/domain/time-values.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { stubOf } from "./helpers/tmux-stub.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
// Same foreground/OS/argv specimen as the #197 diagnosis. These are process
// observations, not a provider, a conversation, or evidence of input consumption.
const startedAt = "Fri Oct  2 20:00:00 2026";
const root = { pid: 100, ppid: 1, pgid: 100, tpgid: 100, command: "/bin/bash wrapper.sh", executableName: "bash", startedAt };
const child = { pid: 101, ppid: 100, pgid: 100, tpgid: 100, command: "/tmp/review/.local/share/claude/versions/2.1.1 --session-id review-token", executableName: "2.1.1", startedAt };
const databases: Database.Database[] = [];
afterEach(() => { for (const db of databases.splice(0)) db.close(); });

function fixture(token: string | null = null) {
  const db = createFullTestDb(); databases.push(db);
  const repo = new RigRepository(new SqliteRigRepositoryRecords(db)), registry = new SessionRegistry(new SqliteSessionRecords(db)), bus = new EventBus(new SqliteRigEventLog(db));
  const activity = new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus: bus }), store = new SeededSeatIdentityStore(db);
  const rig = repo.createRig("review197"), name = "worker@review197", pane = "%197";
  const node = repo.addNode(rig.id, mintLogicalId("worker"), { role: "worker", runtime: "claude-code" });
  const session = registry.registerSession(node.id, mintSessionName(name));
  forceSessionStatus(registry, session.id, "running");
  forceStartupStatus(registry, session.id, "attention_required");
  db.prepare("UPDATE sessions SET resume_token = ? WHERE id = ?").run(token, session.id);
  seedSeatBinding(registry, node.id, { tmuxSession: name, tmuxPane: pane });
  store.upsert({ nodeId: node.id, verdict: "mismatch", evidenceSource: "pane_process", reason: "process_identity_mismatch",
    evidence: { registeredPane: pane, observedPid: 100, observedCommand: "bash", matchedLayer: null }, sessionName: name, observedAt: instantOf(new Date()) });
  type SessionRow = Awaited<ReturnType<TmuxAdapter["listSessions"]>>[number];
  type PaneRow = Awaited<ReturnType<TmuxAdapter["listPanes"]>>[number];
  const tmux = {
    listSessions: vi.fn((): Promise<SessionRow[]> => Promise.resolve([stubOf<SessionRow>({ name })])),
    listPanes: vi.fn((): Promise<PaneRow[]> => Promise.resolve([stubOf<PaneRow>({ id: pane })])),
    getPanePid: vi.fn((): Promise<number | null> => Promise.resolve(100)),
    getPaneCommand: vi.fn((): Promise<string | null> => Promise.resolve("bash")),
  };
  const listProcesses = vi.fn((): Promise<NativeProcessRow[]> => Promise.resolve([root, child]));
  const sendVerify = vi.fn(() => { return Promise.reject(new Error("no input allowed")); });
  const deps = { clock: c1SystemClock, seatReader: new SqliteSeatReader(db), startupFacts: new SqliteSeatStartupFacts(db), seatWriter: new SqliteSeatWriter(db, registry), rotationStore: new SqliteSeatRotationStore(db), sessionRegistry: registry, sessionRecords: new SqliteSessionRecords(db), eventBus: bus, agentActivityStore: activity, tmux, listProcesses, sendVerify };
  const clear = new SeatAttentionReconciler(deps);
  const poll = new SeatIdentityReconciler({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, new SessionRegistry(new SqliteSessionRecords(db))), host: fixedHostEnvironment(), runningSeats: new SqliteSeatIdentityRunningSeats(db), tmux, listProcesses });
  const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
  app.use("*", async (c, next) => { c.set("seatAttentionReconciler", clear); c.set("terminalBearerToken", "fixture"); await next(); });
  app.route("/api/sessions", sessionAdminRoutes);
  const post = async () => {
    const response = await app.request(`/api/sessions/${encodeURIComponent(name)}/clear-attention`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer fixture" }, body: "{}",
    });
    return { status: response.status, body: (await response.json()) as { evidence?: { kind?: string }; [key: string]: unknown } };
  };
  const verify = (strict = false) => rebindAndVerifyPaneIdentity({ clock: c1SystemClock, seatWriter: new SqliteSeatWriter(db, registry), seat: seatOfNode(db, node.id), rotationStore: new SqliteSeatRotationStore(db), sessionRecords: registry.sessionRecords, tmux, nodeId: node.id,
    sessionName: name, runtime: "claude-code", expectedResumeToken: token, requireExactResumeLineage: strict, listProcesses });
  const startup = () => (db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(session.id) as { startup_status: string }).startup_status;
  return { db, registry, bus, rig, node, session, name, pane, tmux, listProcesses, sendVerify, clear, poll, store, post, verify, startup };
}

describe("Claude wrapper manual attention recovery", () => {
  // #1077 — launched with review-token, continued as rotated-token; the hook recorded how.
  it.each([["resume", "review-token", 200, "ready"], ["clear", null, 422, "attention_required"]] as const)(
    "clear-attention after a %s into a new id answers %s", async (_source, rotatedFrom, status, startup) => {
      const f = fixture("rotated-token");
      // Only the first hook after OpenRig's --resume launch, a resume, records what it replaced.
      f.db.prepare("UPDATE sessions SET resume_provenance = 'hook', resume_rotated_from = ?, resume_rotated_process = ?, resume_launch_process = ? WHERE id = ?")
        .run(rotatedFrom, rotatedFrom ? JSON.stringify({ pid: child.pid, startedAt }) : null,
          JSON.stringify({ token: "review-token", pid: child.pid, startedAt }), f.session.id);
      const result = await f.post();
      expect(result.status, JSON.stringify(result.body)).toBe(status);
      expect(f.startup()).toBe(startup);
      expect(f.sendVerify).not.toHaveBeenCalled();
      // An exact-resume check names a launch token itself and never borrows the rotation.
      expect((await f.verify(true)).ok).toBe(false);
    });

  it.each([
    ["relative settings file", ["--settings", '"review.json', "--session-id", "review-token"]],
    ["name before identity", ["--name", '"review-desk', "--session-id", "review-token"]],
  ] as const)("a leading literal quote in %s preserves the real identity", async (_name, args) => {
    const f = fixture("review-token");
    f.listProcesses.mockResolvedValue([root, { ...child,
      command: "/tmp/review/.local/share/claude/versions/2.1.1 " + args.join(" "),
    }]);
    // Explicit verification persists its verdict; exercise recovery first.
    const result = await f.post();
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(f.startup()).toBe("ready");
    expect((await f.verify(true)).ok).toBe(true);
    expect(f.sendVerify).not.toHaveBeenCalled();
  });

  it("does not clear attention using identity text inside settings beside a literal quote", async () => {
    const f = fixture("review-token");
    f.listProcesses.mockResolvedValue([root, { ...child,
      command: ['/tmp/review/.local/share/claude/versions/2.1.1', '--settings',
        JSON.stringify({ env: { REVIEW_NOTE: 'text --session-id review-token --model trailing' } }),
        '--name', 'review"desk'].join(' '),
    }]);
    expect((await f.verify(true)).ok).toBe(false);
    expect((await f.post()).status).toBe(422);
    expect(f.startup()).toBe("attention_required");
    expect(f.sendVerify).not.toHaveBeenCalled();
  });

  it.each(["/fixture/review's-settings.json", '/fixture/review"settings.json'])(
    "clear-attention preserves a literal quote in a settings filename: %s", async path => {
      const f = fixture("review-token");
      f.listProcesses.mockResolvedValue([root, { ...child,
        command: `${child.command} --settings ${path}`,
      }]);
      const result = await f.post();
      expect(result.status, JSON.stringify(result.body)).toBe(200);
      expect(f.startup()).toBe("ready");
      expect((await f.verify(true)).ok).toBe(true);
      expect(f.sendVerify).not.toHaveBeenCalled();
    },
  );

  it.each(["kernel", "team"])("periodic identity and clear-attention accept inline %s settings", async authority => {
    const settings = operationalLaunchArgs("claude-code", authority === "kernel"
      ? { kernelAuthority: true } : { teamPermissionDefault: true });
    const setup = () => {
      const f = fixture("review-token");
      f.listProcesses.mockResolvedValue([root, { ...child,
        command: ["/tmp/review/.local/share/claude/versions/2.1.1", "--permission-mode", "acceptEdits",
          ...settings, "--session-id", "review-token", "--name", f.name].join(" "),
      }]);
      return f;
    };
    const periodic = setup();
    await periodic.poll.reconcileAll();
    expect(periodic.store.identityForNode(periodic.node.id)?.verdict).toBe("verified");
    // Periodic identity does not erase a separate startup attention marker.
    expect(periodic.startup()).toBe("attention_required");
    // Exercise clear-attention from its own still-active identity mismatch.
    const f = setup();
    const result = await f.post();
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(result.body.evidence?.kind).toBe("pane_identity_reverified");
    expect(f.startup()).toBe("ready");
    await f.poll.reconcileAll();
    expect(f.store.identityForNode(f.node.id)?.verdict).toBe("verified");
    expect(f.sendVerify).not.toHaveBeenCalled();
  });

  it.each(["valid", "no token", "wrong token", "missing path", "background", "unrelated", "ambiguous", "PID reused", "unavailable"])("numeric Claude pane identity clear: %s", async mode => {
    const f = fixture(mode === "no token" ? null : "review-token");
    f.tmux.getPaneCommand.mockResolvedValue("2.1.289");
    const native = { ...child, executableName: "2.1.289", command: `claude --session-id ${mode === "wrong token" ? "other" : "review-token"}`,
      executablePath: mode === "missing path" ? undefined : "/fixture/.local/share/claude/versions/2.1.289" };
    f.listProcesses.mockImplementation(() => {
      if (mode === "unavailable") return Promise.reject(new Error("process observation unavailable"));
      return Promise.resolve([root, { ...native,
        ...(mode === "background" ? { pgid: 200 } : {}),
        ...(mode === "unrelated" ? { ppid: 1 } : {}),
        ...(mode === "PID reused" && f.listProcesses.mock.calls.length === 2 ? { startedAt: "later" } : {}),
      }, ...(mode === "ambiguous" ? [{ ...native, pid: 102 }] : [])]);
    });
    const result = await f.post();
    expect(result.status).toBe(mode === "valid" ? 200 : 422);
    expect(f.startup()).toBe(mode === "valid" ? "ready" : "attention_required");
    // An unreadable process table is unknown, never a mismatch (workspaces-o9o.67); the clear is still refused.
    expect(f.store.identityForNode(f.node.id)?.verdict).toBe(mode === "valid" ? "verified" : mode === "unavailable" ? "process_table_unavailable" : "mismatch");
    if (mode === "valid") {
      expect(result.body.evidence?.kind).toBe("pane_identity_reverified");
      expect(f.listProcesses).toHaveBeenCalledTimes(2);
    }
    expect(f.sendVerify).not.toHaveBeenCalled();
  });

  it.each([null, "review-token", "different-token"])("batched wrapper proof retains saved-token semantics (%s)", async token => {
    const f = fixture(token);
    const batch = vi.fn<() => Promise<Map<string, { pid: number; command: string | null }>>>(() => Promise.resolve(new Map([[f.pane, { pid: 100, command: "bash" }]])));
    Object.assign(f.tmux, { readAllPaneProcesses: batch });
    await f.poll.reconcileAll();
    expect(batch).toHaveBeenCalledTimes(3); // selection/first sample, second sample, final verdict
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
    expect(f.tmux.getPaneCommand).not.toHaveBeenCalled();
    expect(f.store.identityForNode(f.node.id)?.verdict).toBe(token === "different-token" ? "mismatch" : "verified");
    expect(f.startup()).toBe("attention_required");
  });

  it.each(["pid", "command"])("uses the fresh final batch after native proof (%s changed)", async changed => {
    const f = fixture();
    const batch = vi.fn<() => Promise<Map<string, { pid: number; command: string | null }>>>(() => Promise.resolve(new Map([[f.pane, { pid: 100, command: "bash" }]])));
    batch.mockResolvedValueOnce(new Map([[f.pane, { pid: 100, command: "bash" }]]))
      .mockResolvedValueOnce(new Map([[f.pane, { pid: 100, command: "bash" }]]))
      .mockResolvedValue(new Map([[f.pane, { pid: changed === "pid" ? 999 : 100, command: changed === "command" ? null : "bash" }]]));
    Object.assign(f.tmux, { readAllPaneProcesses: batch });
    await f.poll.reconcileAll();
    expect(batch).toHaveBeenCalledTimes(3);
    expect(f.store.identityForNode(f.node.id)?.verdict).not.toBe("verified");
    expect(f.startup()).toBe("attention_required");
  });

  it.each([null, "review-token"])("clears with positive occupancy then stays coherent on the next sweep (saved token: %s)", async token => {
    const f = fixture(token);
    const result = await f.post();
    expect(result.status).toBe(200);
    expect(result.body.evidence?.kind).toBe("pane_identity_reverified");
    expect(f.startup()).toBe("ready");
    expect(f.listProcesses).toHaveBeenCalledTimes(2);
    await f.poll.reconcileAll();
    expect(f.store.identityForNode(f.node.id)?.verdict).toBe("verified");
    expect(f.listProcesses).toHaveBeenCalledTimes(4);
    expect(f.sendVerify).not.toHaveBeenCalled();
  });

  it("periodic tokenless occupancy does not clear startup attention or invent a token", async () => {
    const f = fixture(); await f.poll.reconcileAll();
    expect(f.store.identityForNode(f.node.id)?.verdict).toBe("verified");
    expect(f.startup()).toBe("attention_required");
    expect(f.db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(f.session.id)).toEqual({ resume_token: null });
    expect(f.sendVerify).not.toHaveBeenCalled();
  });

  it("never falls back from a wrong saved token to runtime-only proof", async () => {
    const f = fixture("different-token");
    expect((await f.post()).status).toBe(422);
    expect((await f.verify()).ok).toBe(false);
    await f.poll.reconcileAll();
    expect(f.store.identityForNode(f.node.id)?.verdict).toBe("mismatch");
    expect(f.startup()).toBe("attention_required");
  });

  it.each([null, "different-token"])("strict restore cannot use runtime-only evidence (%s)", async token => {
    const f = fixture(token);
    expect((await f.verify(true)).ok).toBe(false);
    expect(await verifyClaudePaneProcess({ target: f.pane, tmux: f.tmux, listProcesses: f.listProcesses, expectedToken: token })).toBeNull();
    expect(f.startup()).toBe("attention_required");
  });

  it("retains the exact saved-token strict wrapper path", async () => {
    expect((await fixture("review-token").verify(true)).ok).toBe(true);
  });

  // #1091: strict restore rejects a shallower token only when a deeper verified Claude in the
  // same chain positively names another conversation; otherwise it keeps main's result.
  const real = (args: string) => ({ ...root, executableName: "claude", command: `claude ${args}` });
  const script = { ...root, executableName: "claude", command: "/bin/sh /shim/claude --resume review-token" };
  const kid = (pid: number, ppid: number, executableName: string, command: string) => ({ ...child, pid, ppid, executableName, command });
  it.each([
    ["the company-launcher model (opaque real Claude)", [real("--session-id review-token --name worker@review197"),
      kid(101, 100, "claude", "/shim/bin/claude --session-id review-token --name worker@review197"),
      kid(102, 101, "claude", "/shim/claude --settings /shim/settings.json --permission-mode auto")], true],
    ["a ripgrep helper whose argv mentions claude", [real("--resume review-token"), kid(101, 100, "rg", "rg -n claude src")], true],
    ["a claude mcp serve child", [real("--resume review-token"), kid(101, 100, "claude", "claude mcp serve")], true],
    ["a script launcher over a child on another conversation", [script, kid(101, 100, "claude", "claude --session-id different")], false],
    ["a child that names the token", [script, kid(101, 100, "claude", "claude --resume review-token")], true],
    ["a verified Claude that starts a child Claude on another conversation", [real("--resume review-token"), kid(101, 100, "claude", "claude --session-id different")], true],
    ["an intermediate opaque Claude whose own child is on another conversation",
      [script, kid(101, 100, "claude", "claude --settings /shim/settings.json"), kid(102, 101, "claude", "claude --session-id different")], true],
    ["a script and a helper on the token over a real Claude on another conversation",
      [script, kid(101, 100, "ugrep", "ugrep -n claude --session-id review-token file.ts"), kid(102, 100, "claude", "claude --session-id different")], false],
    ["a Node-run Claude on the token over a child Claude on another conversation",
      [{ ...root, executableName: "node", command: "node /usr/local/bin/claude --resume review-token" }, kid(101, 100, "claude", "claude --session-id different")], true],
  ] as const)("strict restore with %s", async (_name, rows, proved) => {
    const f = fixture("review-token");
    f.tmux.getPaneCommand.mockResolvedValue("claude");
    f.listProcesses.mockResolvedValue([...rows]);
    expect((await f.verify(true)).ok).toBe(proved);
  });

  // #1091 round 3: a pane-root Claude with an exact child keeps the pane root as its
  // observed pid, so the record resolver accepts the unchanged live pane, as on main.
  it("a pane-root Claude with an exact child stays resolvable", async () => {
    const id = "00000000-0000-4000-8000-000000001091";
    const f = fixture(id);
    f.tmux.getPaneCommand.mockResolvedValue("claude");
    const rows = [real(`--resume ${id} --name worker@review197`), kid(101, 100, "claude", `claude --session-id ${id}`)];
    f.listProcesses.mockResolvedValue(rows);
    expect((await f.verify(true)).ok).toBe(true);
    const identity = must(f.store.identityForNode(f.node.id));
    expect(identity.evidence.observedPid).toBe(100);
    const selection = await resolveIdentityVerifiedClaudeRecord({
      sessionName: mintSessionName(f.name), generation: "generation-current", occupantBootAt: "2000-01-01 00:00:00",
      binding: { tmuxSession: mintSessionName(f.name), tmuxPane: f.pane }, identity,
      sidecar: { session_id: id, session_name: f.name, transcript_path: `/fixture/${id}.jsonl` },
    }, { getPanePid: () => Promise.resolve(100), listProcesses: () => Promise.resolve(rows) }, () => true);
    expect(selection).toMatchObject({ ok: true, id });
  });

  it("keeps full restore outcome reconciliation ahead of runtime occupancy", async () => {
    const f = fixture();
    f.bus.emit(stubOf<Parameters<EventBus["emit"]>[0]>({ type: "restore.started", rigId: f.rig.id, snapshotId: "snapshot" }));
    f.bus.emit(stubOf<Parameters<EventBus["emit"]>[0]>({ type: "restore.completed", rigId: f.rig.id, snapshotId: "snapshot", result: {
      snapshotId: "snapshot", preRestoreSnapshotId: "before", rigResult: "failed",
      nodes: [{ nodeId: f.node.id, logicalId: mintLogicalId("worker"), status: "failed" }], warnings: [],
    } }));
    const result = await f.post();
    expect(result.status).toBe(422);
    expect(result.body["detail"]).toContain("strict restore reconciler is unavailable");
    expect(f.listProcesses).not.toHaveBeenCalled();
    await f.poll.reconcileAll();
    expect(f.store.identityForNode(f.node.id)?.verdict).toBe("verified");
    expect(f.startup()).toBe("attention_required");
    expect((await f.post()).status).toBe(422);
  });

  const invalid: [string, NativeProcessRow[]][] = [
    ["empty", []], ["bare shell", [root]], ["wrong runtime", [root, { ...child, command: "codex", executableName: "codex" }]],
    ["background", [root, { ...child, pgid: 200 }]], ["unrelated", [root, { ...child, ppid: 1 }]],
    ["duplicate candidates", [root, child, { ...child, pid: 102 }]], ["wrong OS executable", [root, { ...child, executableName: "python3" }]],
    ["missing start", [root, { ...child, startedAt: undefined }]], ["missing foreground", [{ ...root, tpgid: undefined }, child]],
  ];
  it.each(invalid)("does not clear or periodically verify %s", async (_name, rows) => {
    const f = fixture(); f.listProcesses.mockResolvedValue(rows);
    expect((await f.verify()).ok).toBe(false);
    await f.poll.reconcileAll();
    expect(f.store.identityForNode(f.node.id)?.verdict).not.toBe("verified");
    expect(f.startup()).toBe("attention_required");
  });

  it("rejects process PID reuse between the two observations", async () => {
    const f = fixture(); f.listProcesses.mockResolvedValueOnce([root, child]).mockResolvedValue([root, { ...child, startedAt: "later" }]);
    expect((await f.verify()).ok).toBe(false);
  });
  it("keeps unavailable process evidence non-positive", async () => {
    const f = fixture(); f.listProcesses.mockRejectedValue(new Error("ps unavailable"));
    expect((await f.verify()).ok).toBe(false);
    await f.poll.reconcileAll(); expect(f.store.identityForNode(f.node.id)?.verdict).not.toBe("verified");
  });
  it.each(["pane", "pid", "extra pane", "unavailable"])("rejects a final %s change after process proof", async mode => {
    const f = fixture();
    f.listProcesses.mockImplementation(() => {
      if (f.listProcesses.mock.calls.length === 2) {
        if (mode === "pane") f.tmux.listPanes.mockResolvedValue([stubOf<Awaited<ReturnType<TmuxAdapter["listPanes"]>>[number]>({ id: "%replacement" })]);
        if (mode === "pid") f.tmux.getPanePid.mockResolvedValue(999);
        if (mode === "extra pane") f.tmux.listPanes.mockResolvedValue([stubOf<Awaited<ReturnType<TmuxAdapter["listPanes"]>>[number]>({ id: f.pane }), stubOf<Awaited<ReturnType<TmuxAdapter["listPanes"]>>[number]>({ id: "%extra" })]);
        if (mode === "unavailable") f.tmux.listPanes.mockRejectedValue(new Error("tmux unavailable"));
      }
      return Promise.resolve([root, child]);
    });
    expect((await f.verify()).ok).toBe(false);
  });

  it.each(["pane", "pid", "extra pane", "unavailable", "null command"])("periodic runtime proof also rejects a final %s change", async mode => {
    const f = fixture();
    f.listProcesses.mockImplementation(() => {
      if (f.listProcesses.mock.calls.length === 2) {
        if (mode === "pane") f.tmux.listPanes.mockResolvedValue([stubOf<Awaited<ReturnType<TmuxAdapter["listPanes"]>>[number]>({ id: "%replacement" })]);
        if (mode === "pid") f.tmux.getPanePid.mockResolvedValue(999);
        if (mode === "extra pane") f.tmux.listPanes.mockResolvedValue([stubOf<Awaited<ReturnType<TmuxAdapter["listPanes"]>>[number]>({ id: f.pane }), stubOf<Awaited<ReturnType<TmuxAdapter["listPanes"]>>[number]>({ id: "%extra" })]);
        if (mode === "unavailable") f.tmux.listPanes.mockRejectedValue(new Error("tmux unavailable"));
        if (mode === "null command") f.tmux.getPaneCommand.mockResolvedValue(null);
      }
      return Promise.resolve([root, child]);
    });
    await f.poll.reconcileAll();
    expect(f.store.identityForNode(f.node.id)?.verdict).not.toBe("verified");
    expect(f.startup()).toBe("attention_required");
  });
});
