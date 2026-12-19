import { c5ClockFromDate } from "./helpers/c5-real-clocks.js";
import { SqliteAgentActivitySessions } from "../src/adapters/sqlite-agent-activity-sessions.js";
import { SqliteSessionNameLookup } from "../src/adapters/sqlite-session-name-lookup.js";
// workspaces-o9o.72: consumers that judged an unreadable process table as "no such process" at base, found by the
// o9o.67 census. Each row makes the table unreadable (a lister that rejects with ProcessTableUnavailableError, or a
// hermetic `ps` that exits 1) and pins that the consumer says "unknown" instead of a false verdict or a false reason;
// each has a control row with a readable table that lacks the process, which keeps today's answer.
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import type { ResumeTokenWrite } from "../src/domain/resume-token-policy.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { activityRoutes } from "../src/routes/activity.js";
import { mockTmuxAdapter } from "./helpers/test-app.js";
import { deriveResumeToken } from "../src/domain/resume-token-capture.js";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import { nodeMonotonicClock } from "../src/adapters/node-monotonic-clock.js";
import { systemClock } from "../src/adapters/system-clock.js";
import { observeClaudePaneStartedAt } from "../src/domain/native-process-lineage.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { ProcessTableUnavailableError, type NativeProcessLister } from "../src/domain/native-process-lineage.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { SessionRecords } from "../src/domain/session-records.js";
import { stubOf } from "./helpers/tmux-stub.js";
import { logicalId as mintLogicalId } from "../src/domain/logical-id.js";
import { forceSessionStatus } from "./helpers/force-session-status.js";
import { sessionName as mintSessionName } from "../src/domain/session-name.js";
import { fixedHostEnvironment } from "./helpers/host-environment.js";
import { SqliteRigEventLog } from "../src/adapters/sqlite-rig-event-log.js";
import { SqliteSessionRecords } from "../src/adapters/sqlite-session-records.js";
import { sessionRecordsContext } from "./helpers/activity-route-context.js";
import { SqliteRigRepositoryRecords } from "../src/adapters/sqlite-rig-repository-records.js";

import { seedSeatBinding } from "./helpers/test-seat-binding.js";
import { must } from "./helpers/must.js";
const unreadable: NativeProcessLister = () => { return Promise.reject(new ProcessTableUnavailableError("fixture", new Error("ps exited 1"))); };
const readableWithoutClaude: NativeProcessLister = () => Promise.resolve([
  { pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242, executableName: "zsh", command: "-zsh", startedAt: "Mon Nov 16 22:00:00 2026" },
]);

describe("o9o.72 A: claude resume never says retry_fresh on an unreadable process table", () => {
  function resumeWith(listProcesses: NativeProcessLister) {
    const tmux: TmuxAdapter = Object.assign(mockTmuxAdapter(), {
      // Only Claude's prompt glyph under a shell foreground: the screen says returned_to_shell, so the process proof decides.
      capturePaneContent: vi.fn(() => Promise.resolve("❯ ")),
      getPaneCommand: vi.fn(() => Promise.resolve("zsh")),
      getPanePid: vi.fn(() => Promise.resolve(4242)),
    });
    return new ClaudeResumeAdapter(tmux, { listProcesses, maxWaitMs: 0, pollMs: 1, sleep: async () => { await Promise.resolve(); } })
      .resume(mintSessionName("worker@rig"), "claude_id", "conv-1", "/tmp");
  }

  it("a shell foreground with Claude's prompt on screen and an unreadable table retains the launch (attention_required)", async () => {
    const result = await resumeWith(unreadable);
    expect(result).toMatchObject({ ok: false, code: "attention_required" });
    expect(result.ok ? "" : result.message).toContain("process table could not be read");
  });

  it("a readable table that lacks Claude at launch time does not prove the launch has exited", async () => {
    const result = await resumeWith(readableWithoutClaude);
    expect(result).toMatchObject({ ok: false, code: "attention_required" });
    if (result.ok) throw new Error("Expected an unresolved resume");
    expect(result.message).toContain("not ready within 0 seconds");
  });
});

describe("o9o.72 B: a resume hook on an unreadable process table keeps the armed launch, never clears it unrecorded", () => {
  const original = "00000000-0000-4000-8000-000000000721";
  const rotated = "00000000-0000-4000-8000-000000000722";
  async function hookWith(listProcesses: NativeProcessLister) {
    const db = createDb();
    migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(new SqliteRigRepositoryRecords(db)), registry = new SessionRegistry(new SqliteSessionRecords(db)), eventBus = new EventBus(new SqliteRigEventLog(db));
    const rig = rigRepo.createRig("o9o72");
    const node = rigRepo.addNode(rig.id, mintLogicalId("test.c"), { runtime: "claude-code" });
    const name = "test-c@o9o72";
    const session = registry.registerSession(node.id, mintSessionName(name));
    forceSessionStatus(registry, session.id, "running");
    seedSeatBinding(registry, node.id, { tmuxSession: name, tmuxPane: "%1" });
    const app: Hono<{ Variables: Record<string, unknown> }> = new Hono();
    app.use("*", sessionRecordsContext(new SqliteSessionRecords(db)));
    app.use("*", async (c, next) => {
      c.set("tmuxAdapter", { getPanePid: () => Promise.resolve(100) });
      c.set("listProcesses", listProcesses);
      c.set("agentActivityStore", new AgentActivityStore({ clock: c5ClockFromDate(() => new Date()), sessions: new SqliteAgentActivitySessions(db, new SqliteSessionNameLookup(db)), eventBus }));
      c.set("activityHookToken", "fixture");
      c.set("sessionRegistry", registry);
      c.set("eventBus", eventBus);
      await next();
    });
    app.route("/api/activity", activityRoutes);
    const post = (body: Record<string, unknown>) => app.request("/api/activity/hooks", { method: "POST",
      headers: { "content-type": "application/json", "x-openrig-activity-token": "fixture" },
      body: JSON.stringify({ eventFamily: "session_identity", sessionName: name, runtime: "claude-code", hookPid: 111, ...body }) });
    expect((await post({ sessionId: original })).status).toBe(200);
    registry.recordResumeLaunch(session.id, original);
    const generation = must(registry.currentOccupantTenure(node.id)).generationUuid;
    const response = await post({ sessionId: rotated, source: "resume", generation, resumeLaunch: original, resumeLaunchFirst: true });
    expect(response.status).toBe(200);
    const row = db.prepare("SELECT resume_token, resume_launch_token, resume_rotated_from FROM sessions WHERE id = ?").get(session.id);
    db.close();
    return row;
  }

  it("the hook's token is stored and the launch stays armed, instead of being consumed with no rotation recorded", async () => {
    expect(await hookWith(unreadable)).toEqual({ resume_token: rotated, resume_launch_token: original, resume_rotated_from: null });
  });

  it("control: a readable table that does not hold the hook's process consumes the launch, as today", async () => {
    expect(await hookWith(readableWithoutClaude)).toEqual({ resume_token: rotated, resume_launch_token: null, resume_rotated_from: null });
  });
});

describe("o9o.72 E: a Claude sidecar is not captured as current while the process table is unreadable", () => {
  const token = "00000000-0000-4000-8000-000000000725";
  const store = { readSidecar: () => ({ ok: true as const, data: { session_id: token, sampled_at: "2026-11-17T01:00:00.000Z" } }) };
  const unreadableStart = (): Promise<string | null> => { return Promise.reject(new ProcessTableUnavailableError("fixture", new Error("ps exited 1"))); };
  const unknownStart = (): Promise<string | null> => Promise.resolve(null);

  it("observeClaudePaneStartedAt rejects as unavailable on an unreadable table, and answers null when the table lacks Claude", async () => {
    const tmux = { getPanePid: () => Promise.resolve(4242) };
    await expect(observeClaudePaneStartedAt({ target: "%1", tmux, listProcesses: unreadable })).rejects.toBeInstanceOf(ProcessTableUnavailableError);
    expect(await observeClaudePaneStartedAt({ target: "%1", tmux, listProcesses: readableWithoutClaude })).toBeNull();
  });

  it("capture skips this cycle with process_table_unavailable", async () => {
    expect(await deriveResumeToken({ runtime: "claude-code", sessionName: "seat@rig" },
      { contextUsageStore: store, claudeProcessStartedAt: unreadableStart })).toEqual({ outcome: "skipped", reason: "process_table_unavailable" });
  });

  it("control: any other unknown start time still captures, as today", async () => {
    expect(await deriveResumeToken({ runtime: "claude-code", sessionName: "seat@rig" },
      { contextUsageStore: store, claudeProcessStartedAt: unknownStart })).toMatchObject({ outcome: "captured", token });
  });

  it.each([["unreadable", unreadableStart, false], ["unknown", unknownStart, true]] as const)(
    "the snapshot refresher's null-fill on an %s start time (writes only when merely unknown)", async (_label, claudeProcessStartedAt, writes) => {
      vi.spyOn(console, "warn").mockImplementation(() => { return; });
      const writeResumeToken = vi.fn((): ResumeTokenWrite => ({ written: true }));
      const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), claudeConfigDir: undefined, host: fixedHostEnvironment(),
        sessionRecords: stubOf<SessionRecords>({ continuityOutcomeOfSession: () => null, sessionRowsHoldingResumeToken: () => [], writeResumeToken, clearResumeToken: vi.fn() }),
        tmuxAdapter: stubOf<TmuxAdapter>({}), contextUsageStore: store, claudeProcessStartedAt, clock: systemClock, monotonicClock: nodeMonotonicClock,
      });
      await refresher.refresh([{ sessionId: "s", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: null, resumeToken: null }]);
      expect(writeResumeToken.mock.calls.length > 0).toBe(writes);
      vi.restoreAllMocks();
    });

  it.each([["unreadable", unreadableStart, false], ["unknown", unknownStart, true]] as const)(
    "the snapshot refresher's freshness re-stamp on an %s start time (stamps only when merely unknown)", async (_label, claudeProcessStartedAt, stamps) => {
      vi.spyOn(console, "warn").mockImplementation(() => { return; });
      const restampResumeFreshness = vi.fn(() => true);
      const refresher = new ResumeMetadataRefresher({ workingDirectory: () => process.cwd(), claudeConfigDir: undefined, host: fixedHostEnvironment(),
        sessionRecords: stubOf<SessionRecords>({ continuityOutcomeOfSession: () => null, sessionRowsHoldingResumeToken: () => [], writeResumeToken: vi.fn((): ResumeTokenWrite => ({ written: true })), clearResumeToken: vi.fn(), restampResumeFreshness }),
        tmuxAdapter: stubOf<TmuxAdapter>({}), contextUsageStore: store, claudeProcessStartedAt, clock: systemClock, monotonicClock: nodeMonotonicClock,
      });
      await refresher.refresh([{ sessionId: "s", sessionName: mintSessionName("seat@rig"), runtime: "claude-code", resumeType: "claude_id", resumeToken: token }], { fillNullOnly: true });
      expect(restampResumeFreshness.mock.calls.length > 0).toBe(stamps);
      vi.restoreAllMocks();
    });
});
